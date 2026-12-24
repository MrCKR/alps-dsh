import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { MODULES } from '../../shared/modules.js'
import { apply } from './host.js'
import { absoluteFilePath, address, createGitVisibility, createTreeViewStore, decode, fileAddress, groups, lanes, previewPlacement, readTreeViewPreference, route, siblingDockPane, toggleGitSidebar, tree, viewStorageKey, writeTreeViewPreference } from './model.js'

test('absoluteFilePath formats Windows drive, UNC, nested repo, and POSIX paths cleanly', () => {
  assert.equal(absoluteFilePath('D:\\workspace\\alps-dsh', '.', 'src/modules/git-sidebar/files.jsx'), 'D:\\workspace\\alps-dsh\\src\\modules\\git-sidebar\\files.jsx')
  assert.equal(absoluteFilePath('D:\\workspace\\alps-dsh\\', 'packages/sub', 'src/index.js'), 'D:\\workspace\\alps-dsh\\packages\\sub\\src\\index.js')
  assert.equal(absoluteFilePath('D:/workspace/alps-dsh', '.', 'README.md'), 'D:\\workspace\\alps-dsh\\README.md')
  assert.equal(absoluteFilePath('D:\\', '.', 'a/b.txt'), 'D:\\a\\b.txt')
  assert.equal(absoluteFilePath('\\\\nas\\team\\repo\\', 'sub', 'dir/file.txt'), '\\\\nas\\team\\repo\\sub\\dir\\file.txt')
  assert.equal(absoluteFilePath('/Users/dev/alps-dsh', 'packages/sub', 'src/app.js'), '/Users/dev/alps-dsh/packages/sub/src/app.js')
  assert.equal(absoluteFilePath('/', '.', 'etc/hosts'), '/etc/hosts')
})

test('tree/list view preference persists globally in localStorage, syncs across sessions/windows, and degrades cleanly', () => {
  const data = new Map()
  const storage = {
    getItem: key => data.has(key) ? data.get(key) : null,
    setItem: (key, value) => { data.set(key, String(value)) },
  }
  const handlers = new Set()
  const win = {
    addEventListener: (type, fn) => { if (type === 'storage') handlers.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'storage') handlers.delete(fn) },
  }
  assert.equal(readTreeViewPreference(storage), false)
  const storeA = createTreeViewStore(() => storage, () => win)
  assert.equal(storeA.get(), false)

  const seen = []
  const unsub = storeA.subscribe(() => seen.push(storeA.get()))
  assert.equal(handlers.size, 1)

  // Toggling to tree persists to localStorage and notifies mounted panels immediately
  storeA.set(true)
  assert.equal(storeA.get(), true)
  assert.deepEqual(seen, [true])
  assert.equal(readTreeViewPreference(storage), true)

  // A freshly mounted store (e.g. after DSH restart or reopening tab) restores the saved global tree view
  const storeB = createTreeViewStore(() => storage, () => win)
  assert.equal(storeB.get(), true)

  // Cross-window localStorage event updates subscribed panels and ignores unrelated keys
  writeTreeViewPreference(false, storage)
  for (const fn of handlers) fn({ key: 'unrelated.key' })
  assert.equal(storeA.get(), true)
  for (const fn of handlers) fn({ key: viewStorageKey })
  assert.equal(storeA.get(), false)
  assert.deepEqual(seen, [true, false])

  // Unsubscribing cleans up window storage listeners without losing persisted user preference
  unsub()
  assert.equal(handlers.size, 0)
  assert.equal(readTreeViewPreference(storage), false)

  // Blocked/throwing storage still toggles in memory without throwing
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } }
  const fallback = createTreeViewStore(() => broken, () => null)
  assert.equal(fallback.get(), false)
  fallback.set(true)
  assert.equal(fallback.get(), true)
})

test('header toggle opens, reveals covered tab without duplicating, and hides visible Git sidebar', () => {
  const calls = []
  let expanded = false
  const tabs = []
  const sidebarRight = {
    tabsIn: () => tabs,
    isExpanded: () => expanded,
    toggleExpanded: () => { expanded = !expanded; calls.push(['toggleExpanded', expanded]) },
    focus: id => calls.push(['focus', id]),
    hide: id => { expanded = false; calls.push(['hide', id]) },
    commandTarget: () => ({ sessionId: 's1', paneId: 'pane1', host: 'dock' }),
    openTabFromTarget: (kind, target) => { expanded = true; tabs.push({ id: 'git-1', kind }); calls.push(['openFromTarget', kind, target.paneId]) },
    openTab: kind => { expanded = true; tabs.push({ id: 'git-1', kind }); calls.push(['openTab', kind]) },
  }
  const vis = createGitVisibility()
  assert.equal(vis.isOpen('s1'), false)

  // 1. First click when closed: opens via openTabFromTarget (replaces sole guide cleanly)
  toggleGitSidebar(sidebarRight, 's1', vis.isOpen('s1'))
  const release = vis.mark('s1', 'git-1')
  assert.equal(vis.isOpen('s1'), true)

  // 2. Click while visible: hides/collapses
  toggleGitSidebar(sidebarRight, 's1', vis.isOpen('s1'))
  release()
  assert.equal(vis.isOpen('s1'), false)

  // 3. Click while collapsed with existing tab: expands and focuses existing tab instead of duplicating
  toggleGitSidebar(sidebarRight, 's1', vis.isOpen('s1'))

  // 4. Click while expanded but covered behind another tab in pane1: focuses existing tab without duplicating
  toggleGitSidebar(sidebarRight, 's1', false)

  assert.deepEqual(calls, [
    ['openFromTarget', 'alps-git', 'pane1'],
    ['hide', 'git-1'],
    ['toggleExpanded', true],
    ['focus', 'git-1'],
    ['focus', 'git-1'],
  ])
})

test('SCM targets sibling docked pane once split, keeping Source Control uncovered across consecutive opens', () => {
  const tabsBySession = new Map([['s1', [{ id: 't-git' }]]])
  const panesByTab = new Map([['t-git', 'pane1']])
  const sidebarRight = {
    tabsIn: sid => tabsBySession.get(sid) || [],
    tabDomain: { occurrence: (_sid, tab) => ({ paneId: panesByTab.get(tab.id) }) },
  }
  const panel = { id: 'pane1', isFloating: false }
  // 1st click: only pane1 exists (plus an unrelated floating tab whose paneId is undefined) -> split pane1
  tabsBySession.get('s1').push({ id: 't-float' })
  panesByTab.set('t-float', undefined)
  assert.equal(siblingDockPane(sidebarRight, 's1', 'pane1'), undefined)
  assert.deepEqual(previewPlacement({ sidebarRight, sessionId: 's1', panel }), { paneId: 'pane1', preferNewPane: true })

  // 2nd & 3rd clicks after pane2 was split open: land directly in pane2 instead of falling back to pane1
  tabsBySession.get('s1').push({ id: 't-file1' })
  panesByTab.set('t-file1', 'pane2')
  assert.equal(siblingDockPane(sidebarRight, 's1', 'pane1'), 'pane2')
  assert.deepEqual(previewPlacement({ sidebarRight, sessionId: 's1', panel }), { paneId: 'pane2' })

  // Also works when Source Control was dragged to the right pane (pane2) and pane1 is on the left
  assert.deepEqual(previewPlacement({ sidebarRight, sessionId: 's1', panel: { id: 'pane2', isFloating: false } }), { paneId: 'pane1' })

  // Opening working file from inside a Diff tab in pane2 stays in pane2 rather than jumping back to pane1
  assert.deepEqual(previewPlacement({ sidebarRight, sessionId: 's1', panel: { id: 'pane2', isFloating: false }, fromDiff: true }), { paneId: 'pane2' })

  // Floating Source Control opens into the default docked surface without replacing the float
  assert.deepEqual(previewPlacement({ sidebarRight, sessionId: 's1', panel: { id: 'float1', isFloating: true } }), {})

  // Closing pane2 merges back to single pane1 -> next click splits again
  tabsBySession.set('s1', [{ id: 't-git' }])
  assert.deepEqual(previewPlacement({ sidebarRight, sessionId: 's1', panel }), { paneId: 'pane1', preferNewPane: true })
})

test('SCM opens native session files with nested repo paths and encoded names', () => {
  const data = { repo:'nested/project #1', path:'网页/hello %.html' }
  const url = 'dsh-resource://file/session/s%201/nested/project%20%231/%E7%BD%91%E9%A1%B5/hello%20%25.html'
  assert.equal(fileAddress('s 1', data), url)
  assert.equal(fileAddress('s 1', {...data, staged:true, commit:'abcd'}), url)
  assert.equal(fileAddress('s', {repo:'.',path:'a.txt'}),'dsh-resource://file/session/s/a.txt')
  for (const path of ['../other.html','/root','C:/other','x\\..\\other','a//b']) assert.equal(fileAddress('s',{repo:'.',path}),null)
})

test('SCM keeps partial changes in both groups and diff addresses separate per repository', () => {
  const file = { path:'目录/a#%.txt', x:'M',y:'M' }
  const parts = groups([file,{path:'b',x:'?',y:'?'},{path:'c',x:'U',y:'U',conflict:true}])
  assert.deepEqual(parts.staged,[file])
  assert.equal(parts.conflict.length,1)
  assert.equal(parts.changes.length,2)
  assert.deepEqual(tree(parts.changes).dirs.get('目录').files,[file])
  const target = {repo:'nested',path:file.path,staged:true}
  assert.equal(decode(address(target)).path,file.path)
  assert.notEqual(address(target),address({...target,repo:'.'}))
  assert.notEqual(address(target),address({...target,staged:false}))
  assert.equal(decode('dsh-resource://file/a'),null)
})
test('graph splits and rejoins lanes on a merge', () => {
  const rows = lanes([['m','a','b'],['b','root'],['a','root'],['root']].map(([hash,...parents])=>({hash,parents})))
  assert.deepEqual(rows.map(r=>r.lane),[0,1,0,0])
  assert.equal(rows[0].edges.length,2)
  assert.equal(rows[3].edges.length,1)
})
test('git sidebar registers one guide and a separate resource viewer, then releases both', async () => {
  const definition = MODULES.find(m=>m.id==='gitSidebar')
  assert.equal(definition.runtime,'both')
  assert.equal(definition.defaultEnabled,true)
  const bundle = await build({entryPoints:[fileURLToPath(new URL('./client.jsx',import.meta.url))],format:'cjs',bundle:true,write:false,loader:{'.css':'text'},external:['react']})
  const module = {exports:{}}
  const effects = []
  const reactStub = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect: fn => { effects.push(fn) },
    useSyncExternalStore: (_sub, get) => get(),
    useId: () => ':r1:',
  }
  new Function('module','require',bundle.outputFiles[0].text)(module, id => id === 'react' ? reactStub : ({}))
  assert.equal(module.exports.inject.includes('sidebarRight'), true)
  const cleanup=[], types=new Map(), slots=new Map(), slotDefs=new Map(), shortcuts=new Map()
  const tabs=[], panes=new Map([['git-tab','pane1']]), navCalls=[]
  const sidebarRight={
    tabsIn:()=>tabs,
    isExpanded:()=>true,
    hide:id=>navCalls.push(['hide',id]),
    commandTarget:()=>({sessionId:'s1',paneId:'pane1',host:'dock'}),
    openTabFromTarget:(k,t)=>navCalls.push(['openFromTarget',k,t.paneId]),
    tabDomain:{occurrence:(_,t)=>({paneId:panes.get(t.id)})},
  }
  const catalog={getSnapshot:()=>[{id:'alps-dsh.git',keys:['Ctrl','Shift','G'],aria:'Control+Shift+G'}],subscribe:()=>()=>{}}
  module.exports.apply({
    effect:f=>cleanup.push(f()),
    inject:(deps,fn)=>{ if (deps.includes('shortcuts')) fn({effect:f=>cleanup.push(f()),shortcuts:{catalog,register:d=>{shortcuts.set(d.id,d);return ()=>shortcuts.delete(d.id)}}}) },
    locale:{register:()=>()=>{},bind:()=>key=>key},
    sidebarRight,
    sidebarRightTabs:{register:d=>{types.set(d.id,d);return ()=>types.delete(d.id)}},
    slots:{inject:(_,f)=>f(),register:(d,c)=>{const k=`${d.name}:${d.key??d.id}`;slots.set(k,c);slotDefs.set(k,d);return ()=>{slots.delete(k);slotDefs.delete(k)}}},
  })
  const [page,diff]=types.values()
  assert.equal(page.guide.length,1)
  assert.equal(page.guide[0].commandId,'alps-dsh.git')
  assert.equal(typeof page.guide[0].icon,'function')
  const guideEl = page.guide[0].icon({size:26})
  const guideSvg = typeof guideEl.type === 'function' ? guideEl.type(guideEl.props) : guideEl
  assert.equal(guideSvg.props.width, 26)
  assert.equal(guideSvg.type, 'svg')
  assert.equal(slots.has(`sidebar.right.pane.tab.title:${page.id}`), true)
  assert.equal(slots.has(`sidebar.right.pane.tab.title:${diff.id}`), true)
  assert.equal(slots.has('conversation.session.header.utilities:@local/alps-dsh/alps-git'), true)
  assert.equal(shortcuts.has('alps-dsh.git'), true)
  assert.equal(diff.canOpen(address({repo:'.',path:'file'})),true)
  assert.equal(diff.canOpen('dsh-resource://file/other'),false)

  // Header quick-open button hides without cwd, opens when closed, and shows shortcut hint
  const HeaderBtn = slots.get('conversation.session.header.utilities:@local/alps-dsh/alps-git')
  const headerInj = slotDefs.get('conversation.session.header.utilities:@local/alps-dsh/alps-git').inject()
  assert.equal(HeaderBtn({...headerInj,sessionId:'empty',useSessions:s=>s({byId:{}}),t:k=>k}), null)
  const btnClosed = HeaderBtn({...headerInj,sessionId:'s1',useSessions:s=>s({byId:{s1:{cwd:'/repo'}}}),t:k=>k})
  assert.equal(btnClosed.props['aria-expanded'], false)
  assert.equal(btnClosed.props.title, 'title (Ctrl+Shift+G)')
  btnClosed.props.onClick()
  assert.deepEqual(navCalls, [['openFromTarget','alps-git','pane1']])

  const opened=[]
  const Body = slots.get(`sidebar.right.pane.tab:${page.id}`)
  const injected = slotDefs.get(`sidebar.right.pane.tab:${page.id}`).inject()
  tabs.push({id:'git-tab',kind:'alps-git'})
  const renderPanel = () => Body({
    ...injected, sessionId:'s1', useSessions:sel=>sel({byId:{s1:{cwd:'/repo'}}}), t:k=>k,
    useTabInfo:()=>({panel:{id:'pane1',isFloating:false},tab:{id:'git-tab',kind:'alps-git',visible:true,signal:new AbortController().signal,actions:{openResource:(u,o)=>opened.push([u,o])}}}),
  })
  renderPanel().props.open({repo:'.',path:'graph.jsx'})
  const cleanups = effects.splice(0).map(fn => fn()).filter(Boolean)
  const btnOpen = HeaderBtn({...headerInj,sessionId:'s1',useSessions:s=>s({byId:{s1:{cwd:'/repo'}}}),t:k=>k})
  assert.equal(btnOpen.props['aria-expanded'], true)
  assert.equal(btnOpen.props['aria-label'], 'hideTitle')
  btnOpen.props.onClick()
  assert.deepEqual(navCalls.at(-1), ['hide','git-tab'])
  cleanups.forEach(fn => fn())

  tabs.push({id:'file-1'}); panes.set('file-1','pane2')
  renderPanel().props.open({repo:'.',path:'files.jsx'})
  renderPanel().props.open({repo:'.',path:'files.jsx'},'file')

  // DiffView's openFile action opens native working file inside pane2
  const diffUrl = address({repo:'.',path:'files.jsx'})
  const diffView = Body({
    ...injected, sessionId:'s1', useSessions:sel=>sel({byId:{s1:{cwd:'/repo'}}}), t:k=>k,
    useTabInfo:()=>({panel:{id:'pane2',isFloating:false},tab:{id:'diff-1',kind:'alps-git-diff',contentId:diffUrl,visible:true,signal:new AbortController().signal,actions:{openResource:(u,o)=>opened.push([u,o])}}}),
  })
  diffView.props.openFile()

  assert.deepEqual(opened,[
    [address({repo:'.',path:'graph.jsx'}),{kind:'alps-git-diff',paneId:'pane1',preferNewPane:true}],
    [address({repo:'.',path:'files.jsx'}),{kind:'alps-git-diff',paneId:'pane2'}],
    ['dsh-resource://file/session/s1/files.jsx',{paneId:'pane2'}],
    ['dsh-resource://file/session/s1/files.jsx',{paneId:'pane2'}],
  ])
  cleanup.reverse().forEach(f=>f())
  assert.equal(types.size+slots.size+shortcuts.size,0)
})
test('clicking a file row opens Diff by default while hover and menu Open File open native preview', async () => {
  const bundle = await build({entryPoints:[fileURLToPath(new URL('./files.jsx',import.meta.url))],format:'cjs',bundle:true,write:false,loader:{'.css':'text'},external:['react']})
  const mod = { exports: {} }
  const reactStub = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => typeof type === 'function' ? type({ ...props, children: children.length <= 1 ? children[0] : children }) : ({ type, props: { ...props, children } }),
    useState: init => [init, () => {}],
    useEffect: () => {},
    useRef: init => ({ current: init }),
    useId: () => ':r1:',
  }
  new Function('module','require',bundle.outputFiles[0].text)(mod, id => id === 'react' ? reactStub : ({}))
  const calls = []
  let menuEntries = []
  const copied = []
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: text => { copied.push(text) } } },
  })
  try {
    const tree = mod.exports.Files({
      kind: 'changes', title: 'Changes', asTree: false, t: (zh) => zh,
      files: [{ path: 'src/app.js', x: ' ', y: 'M' }, { path: 'src/gone.js', x: ' ', y: 'D' }],
      open: (data, mode) => calls.push([data, mode]),
      resolvePath: p => absoluteFilePath('D:\\workspace\\alps-dsh', 'sub', p),
      run: () => {}, confirm: () => {},
      menu: (_title, entries) => { menuEntries = entries },
    })
    const findNodes = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc
      if (Array.isArray(node)) { for (const c of node) findNodes(c, pred, acc); return acc }
      if (pred(node)) acc.push(node)
      findNodes(node.props?.children, pred, acc)
      return acc
    }
    const rows = findNodes(tree, n => n.type === 'div' && n.props?.className === 'sc-row sc-file')
    assert.equal(rows.length, 2)

    // Modified file: primary click opens Diff; hover "打开文件" opens native file; context menu has Diff, Open File, Copy Absolute & Relative Path
    const modButtons = findNodes(rows[0], n => n.type === 'button')
    modButtons[0].props.onClick({})
    assert.deepEqual(calls.at(-1), [{ path: 'src/app.js', staged: false, oldPath: undefined }, 'diff'])
    const openFileBtn = modButtons.find(b => b.props?.title === '打开文件')
    assert.ok(openFileBtn)
    openFileBtn.props.onClick()
    assert.deepEqual(calls.at(-1), [{ path: 'src/app.js' }, 'file'])
    rows[0].props.onContextMenu({ preventDefault() {} })
    assert.deepEqual(menuEntries.slice(0, 2).map(e => e[0]), ['查看差异', '打开文件'])
    const copyAbs = menuEntries.find(e => e[0] === '复制绝对路径')
    const copyRel = menuEntries.find(e => e[0] === '复制相对路径')
    assert.ok(copyAbs && copyRel)
    copyAbs[1]()
    copyRel[1]()
    assert.deepEqual(copied, ['D:\\workspace\\alps-dsh\\sub\\src\\app.js', 'src/app.js'])

    // Deleted file: primary click opens Diff; no "打开文件" hover button or menu item; still allows Copy Absolute Path
    const delButtons = findNodes(rows[1], n => n.type === 'button')
    assert.equal(delButtons.find(b => b.props?.title === '打开文件'), undefined)
    delButtons[0].props.onClick({})
    assert.deepEqual(calls.at(-1), [{ path: 'src/gone.js', staged: false, oldPath: undefined }, 'diff'])
    rows[1].props.onContextMenu({ preventDefault() {} })
    assert.equal(menuEntries.some(e => e[0] === '打开文件'), false)
    assert.equal(menuEntries.some(e => e[0] === '复制绝对路径'), true)
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav)
    else delete globalThis.navigator
  }
})

test('git route checks local origin, session directory, write mode, confirmation and disposal', async t => {
  const cwd = await mkdtemp(join(tmpdir(),'alps-scm-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const cleanup=[]
  let endpoint,mode='read-only'
  apply({effect:f=>cleanup.push(f()),inject(){},connection:{fetch:{register(d){endpoint=d;return ()=>{endpoint=null}}}},
    sessionController:{resolveAgent:async()=>({agent:{session:{header:{cwd}}}})},sandboxPolicy:{resolve:()=>({mode})}})
  const send = (op, path=cwd, origin='http://localhost')=>endpoint.fetch(new Request('http://localhost'+route,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({sessionId:'s',cwd:path,operation:{op}})}))
  assert.equal(endpoint.path,route)
  assert.equal((await send('discover')).status,200)
  assert.equal((await send('discover',cwd,'http://example.org')).status,400)
  assert.equal((await send('discover','wrong')).status,400)
  assert.equal((await send('init')).status,400)
  mode='workspace-write'
  assert.equal((await send('init')).status,200)
  assert.equal((await (await send('discard')).json()).error,'Confirmation required')
  cleanup.forEach(f=>f())
  assert.equal(endpoint,null)
})
