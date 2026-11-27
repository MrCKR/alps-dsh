import { defineTool } from '@deepseek-ai/dsh-tools'
import { operateOnDraft, parseDraftJson, publicDraftError } from './collaboration-store.js'
import { DEFAULT_PAGE_ASPECT_RATIO, MAX_COMMAND_BYTES, PAGE_ASPECT_RATIOS } from './model.js'
import { DRAFT_ROUTE } from './shared-client.js'

const MAX_REQUEST_BYTES = MAX_COMMAND_BYTES + 1024
export const DRAFT_TOOL = 'ui_prototype_draft'
// Import, apply, withdraw and permanent deletion are only available through the owner's UI route.
const TOOL_ACTIONS = Object.freeze(['list', 'read', 'begin', 'patch', 'replace_page', 'finish', 'create', 'save', 'undo'])

const LAYOUT_GUIDE = 'A page or container layout controls its direct children: {mode:"vertical"|"horizontal"|"free",gap,padding}. Scroll belongs on the container that should scroll.'
const DOCUMENT_GUIDE = [
  'Complete JSON document for create or save: {title,pages:[{id,name,layout,nodes,aspectRatio?}]}.',
  `Optional aspectRatio: ${PAGE_ASPECT_RATIOS.join(', ')} (default ${DEFAULT_PAGE_ASPECT_RATIO}).`,
  'Containers: {id,parentId,note,layout,sizing,weight,scroll,x?,y?,w?,h?,dockX?,dockY?}.',
  'Use parentId="" for page root or the parent container ID. Keep sibling order, unrelated data and stable IDs on save. IDs use lowercase letters, digits and hyphens.',
  'Use note to describe role and interactions. See patch_json for layout and sizing semantics.',
].join(' ')
const PATCH_GUIDE = [
  'For patch only. Non-empty JSON object with only fields to change: note, layout, sizing, weight, scroll, x, y, w, h, dockX, dockY. Nested layout also merges; omitted fields stay as read.',
  LAYOUT_GUIDE,
  'In auto layout, sizing="fixed" uses w/h, "content" fits children, and "fill" spans the cross axis and shares remaining main-axis space by weight.',
  'With a free-layout parent, dockX controls horizontal placement and dockY vertical placement. Values: start, center, end, stretch (fills the parent inner extent on that axis), or null (clears the anchor). For vertical stretch only, use {"dockY":"stretch"}.',
].join(' ')

function describeConflict(result, request) {
  if (result.code !== 'conflict') return result
  const attempted = request.revision === undefined ? '' : `Requested revision ${request.revision}. `
  const current = result.revision === null ? 'Current revision unavailable.' : `Current revision ${result.revision}.`
  const retryRead = { action: 'read', id: result.id, ...(request.pageId === undefined ? {} : { pageId: request.pageId }) }
  const next = request.action === 'read' ? 'Read again.' : 'No change was saved. Read again, verify the target and reapply the intended edit using the returned revision.'
  return { ...result, message: `${attempted}${current} ${next}`, retryRead }
}

function createTool(run) {
  return defineTool({
    name: DRAFT_TOOL,
    description: [
      'Read and edit live UI prototype drafts in the current workspace.',
      'For @ [ui-prototype-draft scope=draft draftId=…], read by id. For scope=page with pageId=…, read by id and pageId. The older “UI prototype draft Title (UUID)” or “UI 原型草稿 名称 (UUID)” is a whole-draft reference. Use IDs; labels are for display.',
      'For a [ui-prototype-html …] header followed by an HTML code block, use that fixed code for implementation. For legacy HTML @file references, read the referenced file.',
      'For an existing page edit, read the referenced page and then begin an AI edit round. If that page already has an editing round, resume with its returned round.id (roundId) and revision. Only one page and one round per prototype may be edited at a time.',
      'Identify containers by note, hierarchy and geometry. Ask if the target is ambiguous. Commit via patch or explicitly replace_page, using each returned revision for the next commit. Finish when done. Each commit is visible on the canvas. Finish enters pending review, and the user applies or withdraws it from the canvas.',
      'On conflict, follow retryRead and verify the same round and target before retrying. A withdrawn or applied round cannot be reused. If the round is pending, leave it for the user.',
    ].join(' '),
    parameters: {
      action: { type: 'string', enum: [...TOOL_ACTIONS], required: true, description: 'list finds prototypes, read fetches content, begin opens an edit round, patch updates its existing containers, replace_page replaces its full page, finish requests user review. create starts a prototype. Legacy save/undo operate on the full prototype outside a round.' },
      id: { type: 'string', description: 'Stable prototype ID (draftId in reference, or id from list/create). Required except for list and create.' },
      pageId: { type: 'string', description: 'Stable page ID, required for begin, patch and replace_page. Pass on finish to keep retries page-scoped. With read, returns just that page and any active round; omit for the full prototype and its page IDs.' },
      nodeId: { type: 'string', description: 'For a single patch, pass the exact container id from the selected page nodes. Container IDs are scoped to that page. Omit for a changes_json batch.' },
      roundId: { type: 'string', description: 'Required for patch, replace_page and finish. Use round.id returned by begin or read. To resume after interruption, read the page and check round.status is editing.' },
      revision: { type: 'integer', description: 'Required for begin, patch, replace_page, finish, save and undo. Use the revision (concurrency token) from the latest read or commit. Omit on read to fetch content. appliedRevision identifies the last formal version when present.' },
      offset: { type: 'integer', description: 'For list pagination, pass nextOffset from the previous list result.' },
      title: { type: 'string', description: 'Optional title when creating a blank prototype.' },
      document_json: { type: 'string', description: DOCUMENT_GUIDE },
      patch_json: { type: 'string', description: PATCH_GUIDE },
      changes_json: { type: 'string', description: 'For action=patch, submit multiple container changes atomically as a JSON array of {nodeId,patch}. Each nodeId appears once. patch uses the same fields as patch_json. Omit nodeId and patch_json when using this.' },
      page_json: { type: 'string', description: 'For action=replace_page only. Complete replacement page JSON {id,name,layout,nodes,aspectRatio?}, using the document_json page format. id must match pageId. The remaining pages stay as read.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute({ action, id, pageId, nodeId, roundId, revision, offset, title, document_json, patch_json, changes_json, page_json }, exec) {
      if (!TOOL_ACTIONS.includes(action)) throw new Error(`Choose one of: ${TOOL_ACTIONS.join(', ')}.`)
      try {
        const request = { action, id, pageId, nodeId, roundId, revision, offset, title }
        if (document_json !== undefined) request.document = parseDraftJson(document_json)
        if (patch_json !== undefined) request.patch = parseDraftJson(patch_json)
        if (changes_json !== undefined) request.changes = parseDraftJson(changes_json)
        if (page_json !== undefined) request.page = parseDraftJson(page_json)
        const result = await run(exec.agent, request, exec.signal)
        return JSON.stringify(describeConflict(result, request))
      } catch (error) {
        throw new Error(publicDraftError(error))
      }
    },
  })
}

async function readDraftRequest(request) {
  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return parseDraftJson(Buffer.concat(chunks, size).toString('utf8'))
      size += value.byteLength
      if (size > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => {})
        throw new Error('Draft request is too large.')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
}

async function handleDraftRequest(request, run, sessions, lifetime) {
  const respond = (body, status = 200) => Response.json(body, {
    status, headers: { 'cache-control': 'no-store' },
  })
  if (!request.body || request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return respond({ error: 'Expected a JSON draft request.' }, 415)
  }
  const signal = AbortSignal.any([request.signal, lifetime])
  let body
  try {
    signal.throwIfAborted()
    body = await readDraftRequest(request)
  } catch {
    return respond({ error: 'Invalid or oversized draft request.' }, 400)
  }
  const { sessionId, request: operation } = body ?? {}
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128
    || /[\x00-\x20\x7f]/u.test(sessionId) || !operation || typeof operation !== 'object' || Array.isArray(operation)) {
    return respond({ error: 'A session and a draft operation are required.' }, 400)
  }
  try {
    signal.throwIfAborted()
    const result = await sessions.resolveAgent(sessionId)
    if (!result.agent) return respond({ error: 'The requested session is unavailable.' }, 404)
    return respond(await run(result.agent, operation, signal))
  } catch (error) {
    return respond({ error: publicDraftError(error) }, 400)
  }
}

export function registerCollaboration(ctx) {
  const lifetime = new AbortController()
  const run = (agent, request, signal) => {
    const session = agent?.session
    if (!session?.header?.cwd) return operateOnDraft(ctx.fs, undefined, request, AbortSignal.any([lifetime.signal, signal]))
    const policy = ctx.sandboxPolicy.resolve({ session })
    return operateOnDraft(ctx.fs, policy, request, AbortSignal.any([lifetime.signal, signal]))
  }
  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: DRAFT_ROUTE,
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: request => handleDraftRequest(request, run, ctx.sessionController, lifetime.signal),
    })
    return () => {
      lifetime.abort()
      dispose()
    }
  }, 'ui-prototype: background draft route')
  ctx.inject(['tools'], scope => {
    scope.effect(() => scope.tools.register(createTool(run)), 'ui-prototype: shared draft tool')
  })
}
