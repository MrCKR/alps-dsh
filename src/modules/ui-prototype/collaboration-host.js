import { defineTool } from '@deepseek-ai/dsh-tools'
import { operateOnDraft, parseDraftJson, publicDraftError } from './collaboration-store.js'
import { DEFAULT_PAGE_ASPECT_RATIO, MAX_COMMAND_BYTES, PAGE_ASPECT_RATIOS } from './model.js'
import { DRAFT_ROUTE } from './shared-client.js'

const MAX_REQUEST_BYTES = MAX_COMMAND_BYTES + 1024
export const DRAFT_TOOL = 'ui_prototype_draft'
// The exact Connection route is owner-only. Draft deletion stays outside the model tool.
const TOOL_ACTIONS = Object.freeze(['list', 'read', 'create', 'save', 'undo'])

const DOCUMENT_GUIDE = [
  'Complete JSON document for create or save. Shape: {title,pages:[{id,name,layout,nodes,aspectRatio?}]}',
  `Optional per-page aspectRatio: ${PAGE_ASPECT_RATIOS.join(', ')} (default ${DEFAULT_PAGE_ASPECT_RATIO})`,
  'Layout at each page or container: {mode:"vertical"|"horizontal"|"free",gap,padding}',
  'Container: {id,parentId,note,layout,sizing:"fixed"|"content"|"fill",weight,scroll}',
  'Use an empty parentId at page root. ID strings are lowercase letters, digits and hyphens. Order siblings in nodes to set their order in the layout.',
  'Prefer vertical or horizontal layout. For relative space, assign fill siblings weights such as 1 and 2. Use content for compact sections or fixed for a proportional box.',
  'Optional x,y,w,h are internal sketch hints and can be omitted. For existing containers preserve values unless changing their geometry. Enable scroll on the intended scroll container.',
  'Describe each container’s role and interactions in note. For save keep unrelated containers and IDs unchanged.',
].join('. ')

function createTool(run) {
  return defineTool({
    name: DRAFT_TOOL,
    description: 'Create and edit shared UI prototype drafts shown in the sidebar for this workspace. List or read a draft first when its ID or revision is unknown. On conflict, read again and reapply the requested changes to the new revision.',
    parameters: {
      action: { type: 'string', enum: [...TOOL_ACTIONS], required: true },
      id: { type: 'string', description: 'Draft ID returned by list or create. Required for read, save and undo.' },
      revision: { type: 'integer', description: 'Latest draft revision required for save and undo. With read, omit to get the full draft.' },
      offset: { type: 'integer', description: 'For list pagination, pass nextOffset from the previous list result.' },
      title: { type: 'string', description: 'Optional title when creating a blank draft.' },
      document_json: { type: 'string', description: DOCUMENT_GUIDE },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute({ action, id, revision, offset, title, document_json }, exec) {
      if (!TOOL_ACTIONS.includes(action)) throw new Error('Choose list, read, create, save or undo.')
      try {
        const request = { action, id, revision, offset, title }
        if (document_json !== undefined) request.document = parseDraftJson(document_json)
        return JSON.stringify(await run(exec.agent, request, exec.signal))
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
