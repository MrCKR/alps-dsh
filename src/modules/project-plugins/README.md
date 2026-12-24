# 项目级插件

在「设置 → alps-dsh」打开「项目级插件」，打开某个工作区（或其子目录、关联 Git worktree）的会话时，DSH 自动发现、隔离挂载并热重载该工作区自己的插件。支持单文件 Host 工具（`.dsh/.alps-dsh/*.mjs`）、免 `cordis.patch.yml` 的包目录以及完整 DSH Bundle。完整规范见 [项目级插件说明](../../../docs/PROJECT-PLUGINS.md)。

## 模块结构

- `store.js`：在 `profileContext.dir/alps-dsh/project-plugins.json` 原子持久化按工作区、按 Bundle 的启停状态。
- `discovery.js`：扫描 `.dsh/.alps-dsh/`，支持单文件 `.mjs`/`.js` 插件（含共享辅助目录哈希）、免 patch 包目录、纯 Client Bundle 与完整 Bundle；递归哈希文件内容生成 `revision`，读取 `locale/{zh,en}.json` 显示元数据，并提供带边界校验的 `readBundleAsset()`。
- `native-host.js`：用原生 Loader 挂载条目；通过 `node:module` `registerHooks` 向 Bundle 内传递 ESM `import` 注入 `?alps-project-revision=<rev>` 实现免重启热更新；通过 `isolate('projectPlugin')` 提供 Host `ctx.projectPlugin`（`handle()` + `emit()`）。
- `runtime.js`：最深工作区祖先匹配与 `workspace.sessionIds` 回退匹配、文件监听驱动刷新、带 `eventSeq` 游标的 `watch` 长轮询（同时支持热重载通知与 `emit` 实时推送）、`toggle`、`asset` 与非阻塞 `call` RPC 调度。
- `host.js`：注册 `/api/alps-dsh/project-plugins` 路由，校验来源与请求结构，维护带防抖和重建保护的 `.dsh/.alps-dsh` 文件监听。
- `client-runtime.js`：管理前台会话生命周期、依赖排序、样式回收、`autoWatch` 长轮询（状态变化自动重载、实时事件就地派发不重置 UI）与 `toggle()` 接口。
- `client.js`：隔离并守卫受支持的会话级插槽、前台根列表插槽（含自定义 `tool.call.toolview`、`contextMenu.icon` 与内置工具保护）、Client `ctx.projectPlugin`（`call` / `on` / `readAsset` / `assetUrl`）及会话守卫的 `locale`、`shortcuts`、`contextMenus`、`theme`（仅限 `overrideTokens`/`register`）、`layout`、`uiConversation`，并在会话顶栏按需渲染管理浮层。

## 运行边界

项目插件与 DSH 在同一 Node 进程运行，拥有宿主权限；Agent 作用域与 isolate 仅隔离注册范围与服务。单插件失败按 `revision` 熔断，保存修改后自动重载。

## 开发验证

```sh
pnpm run check
pnpm run test:project-plugins-host
```

`test:project-plugins-host` 需要 `DSH_NODE_EXECUTABLE` 与 `DSH_INSTALL_DIR` 指向正在运行的宿主，在临时目录验证双项目隔离、ESM 子模块热重载、单文件插件与实时 `emit`/`watch` 推送、子目录会话命中、RPC、启停与清理。
