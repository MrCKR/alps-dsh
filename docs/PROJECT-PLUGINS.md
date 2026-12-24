# 项目级插件

项目级插件存放在 DSH 已登记工作区根目录下的 `.dsh/.alps-dsh/`。保存文件即自动热重载，无需手动点击刷新或重启 DSH，并严格按当前工作区（含子目录与关联 Git worktree）与前台会话隔离。

## 三种渐进式写法

### 1. 单文件 Host 工具（零配置）

直接在 `.dsh/.alps-dsh/` 放一个 `.mjs` 或 `.js` 文件（当该目录根部没有 `package.json` 时生效），无需 `package.json` 与 `cordis.patch.yml`。同目录下的非包辅助目录（如 `_lib/`、`shared/`）会自动纳入内容哈希与 ESM 热更新：

```js
// my-project/.dsh/.alps-dsh/my-tool.mjs
import { defineTool } from '@deepseek-ai/dsh-tools'

export const inject = ['tools', 'systemPrompt', 'projectPlugin']
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'my_project_tool',
    description: '项目专属工具',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: () => 'ok',
  })))
}
```

### 2. 免 Patch 的包目录（推荐）

在子目录放 `package.json` + `index.js` 和/或 `client.js`，无需手写 `cordis.patch.yml`：

- 仅含 `dsh.client` 与 `exports['./client']` 时作为纯界面插件加载；
- 声明 `exports['.']`、`main`、`dsh.bundle: true / { config }` 或存在 `index.js` 时自动合成 Host 入口（`dsh.bundle.config` 作为初始 `config` 传入 `apply(ctx, config)`）。

### 3. 完整 DSH Bundle（兼容全部原生规范）

```text
my-project/
  .dsh/.alps-dsh/
    my-tool/
      package.json
      cordis.patch.yml   # 可选；免 patch 写法可直接省略
      index.js           # Host 入口（可自由拆分子模块，保存即热重载）
      sub/helper.js      # 传递 ESM 子模块改动同样免重启生效
      client.js          # Client 单文件入口（window.__ModuleLoader__.load）
      locale/zh.json     # 可选：meta.title / meta.description
      assets/icon.svg    # 可选：通过 ctx.projectPlugin.readAsset / assetUrl 读取
```

```json
{
  "name": "@local/my-tool",
  "version": "1.0.0",
  "type": "module",
  "description": "项目专属工具与侧栏视图",
  "engines": { "dsh": ">=0.3.0-rc.3 <0.3.1-0" },
  "exports": { ".": "./index.js", "./client": "./client.js" },
  "dsh": {
    "title": "我的项目工具",
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": ["@deepseek-ai/dsh-client-ui-sidebar-right"]
    }
  }
}
```

```yaml
- insert:
    - id: my-tool
      name: '@local/my-tool'
      config: {}
```

## Host 能力（Agent 工具、提示词、命令、Skill 与实时事件）

Host 沿用原生 `apply(ctx, config)`、`inject`、`Config` 和 `ctx.effect()`：

- `ctx.tools.register()` 注册仅当前项目会话可见的 AI 工具。
- `ctx.systemPrompt.section()` 补充项目使用说明。
- 支持 `commands`（斜杠命令）、`skills`（运行时 Skill）等遵循 Agent 作用域的原生服务；工具或命令可用 `agent.inject()` 把内容送到当前 Agent 的下一步。
- **隔离的 `ctx.projectPlugin` 服务**：
  - `bundleId` / `packageName` / `revision` / `bundleRoot` / `workspaceRoot` / `workspaceId` / `sessionId` / `agent` / `signal`
  - `handle(method, (params, { signal, agent, sessionId, workspace }) => result)`：注册仅当前会话、当前 Bundle 可调用的方法（返回清理函数）。
  - `emit(event, data)`：向当前会话挂载的同 Bundle Client 实时推送 JSON 事件（单条上限 64 KiB，经由 `watch` 通道即时送达，不触发 UI 重载/卸载）。

## Client 能力（UI 插槽、双向通信、资源与会话级服务）

只有当前主窗口切到所属工作区的会话时，Client 插件才会挂载；切到其他工作区或全局页面时，所有注册会立即同步卸载：

- **Host ⇄ Client 双向通信与资源**：
  - `await ctx.projectPlugin.call(method, params, { signal })`：调用 Host `handle()` 方法。
  - `ctx.projectPlugin.on(event, (data, eventName) => ...)`：实时监听 Host `emit()` 事件（支持 `'*'` 通配），不中断界面状态，切走会话自动取消订阅。
  - `await ctx.projectPlugin.readAsset(relativePath, { signal })`：安全读取 Bundle 内静态资产（拒绝越界与符号链接，单文件上限 4 MiB）。
  - `await ctx.projectPlugin.assetUrl(relativePath, { signal })`：返回可直接用于 `<img>` 或样式的 `data:` URL。
- **受支持的原生 UI 插槽**：
  - 右侧栏与交付物：`sidebar.right.pane.tab`、`sidebar.right.pane.tab.title`、`sidebar.right.tab.guide.entry`、`sidebar.right.tab.menu.item`、`sidebar.right.tab.files.actions`、`sidebar.right.tab.document`、`sidebar.right.tab.document.actions`、`sidebar.right.tab.document.action`、`deliverables.file.actions`、`deliverables.review.file.actions`
  - 会话顶栏与侧面板：`conversation.session.header.actions`、`conversation.session.header.utilities`、`conversation.session.panel.activity.icon`、`conversation.session.panel.section`、`conversation.session.panel.section.actions`、`conversation.session.panel.environment.row`、`conversation.session.panel.activity.item.content`、`conversation.session.panel.activity.item.details`、`conversation.session.panel.activity.item.actions`、`conversation.session.panel.activity.item.status`
  - 输入区与顶部区：`conversation.input.left`、`conversation.input.right`、`conversation.input.overlay`、`conversation.input.dock`、`conversation.composer.dock`、`conversation.input.model.options`、`conversation.input.model.pane`、`conversation.input.placeholder`、`conversation.hero.options`、`conversation.plan-review.actions`
  - 聊天流与自定义工具视图：`tool.call.toolview`（仅限自定义工具，禁止覆盖内置工具卡片）、`conversation.chat.node`、`conversation.chat.commandview`、`conversation.chat.turnTail`、`conversation.chat.assistant-actions`、`conversation.chat.user-actions`、`conversation.chat.selection-actions`、`conversation.chat.markdown.fence`
  - 前台会话守卫的根列表插槽（切走自动隐藏并撤销）：`shell.overlay`、`sidebar.right.tab.guide.actions`、`conversation.session.header.views.actions`、`contextMenu.icon`
- **受会话守卫与自动清理的 Client 服务**（切走会话时全部自动回收）：
  - `ctx.sidebarRightTabs`、`ctx.sidebarRight`、`ctx.slots`、`ctx.locale`
  - `ctx.shortcuts`（`register()` 在非前台会话自动返回 `blocked`）
  - `ctx.contextMenus`（`register()` 自动过滤不匹配的 `target.sessionId`）
  - `ctx.theme`（允许带前缀的 `overrideTokens()` 与 `register()`，禁止调用全局 `setTheme()` / `setFontSize()`）
  - `ctx.layout`（`openRightbar` / `closeRightbar` / `toggleSidebar` / `selectPanel`）
  - `ctx.uiConversation`（`events` / `views` / `groups` / `userText` / `interactions` 的 `register()` 自动随会话撤回）

## 热重载与工作区匹配

- **全自动热重载**：Host 监听 `.dsh/.alps-dsh/`（目录尚未创建时监听上层并在创建后自动接入），跳过 `node_modules`、`.git` 及临时交换文件；递归计算 Bundle 与共享辅助目录哈希作为 `revision`。
- **ESM 子模块热更新**：通过 Node `registerHooks` 将 `?alps-project-revision=<rev>` 传递到 Bundle 目录（及单文件模式的 `.dsh/.alps-dsh/`）内所有非 `node_modules` 的传递 `import`，修改子模块免重启生效。
- **Client 无感同步**：前端通过 `action: 'watch'` 长轮询同时接收状态变更（自动重建界面）与 `emit` 实时事件（就地派发，不重置界面）。
- **子目录与 Worktree 会话**：匹配层级最深的已登记工作区祖先目录，并对外部 Git worktree 回退匹配 `workspace.sessionIds`。

## 管理与启停

1. 打开「设置 → alps-dsh」，确认「项目级插件」已打开。
2. 当工作区存在项目插件或诊断信息时，会话顶栏右上角显示「项目级插件」胶囊按钮（无插件且无错误时自动隐藏）。
3. 点击浮层可查看每个插件的标题、版本、`Host`/`Client` 标签、描述、诊断信息、手动重载，以及按工作区独立启停的开关（持久化在宿主配置目录 `alps-dsh/project-plugins.json`，不污染项目 Git 工作区）。

## 运行边界与测试

- 项目插件与 DSH 在同一 Node 进程以宿主权限运行。Agent 作用域与 isolate 隔离注册范围和服务，不限制操作系统权限；只加载自己维护或信任的项目代码。
- 单个 Bundle 启动失败按 `revision` 熔断，保存修改后自动重试。
- `engines.dsh` 应写成范围（如 `>=0.3.0-rc.3 <0.3.1-0`）。
- Client 暂不支持独立分包 chunk；资源通过 `readAsset` / `assetUrl` 按需加载。
- `pnpm run check` 运行整包检查；`pnpm run test:project-plugins-host` 在真实安装的 DSH 上验证同名 Bundle 隔离、ESM 子模块热重载、单文件插件、`emit`/`watch` 实时推送、子目录命中、`projectPlugin.handle` RPC、启停与卸载清理。
