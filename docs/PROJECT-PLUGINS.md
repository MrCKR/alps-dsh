# 项目级插件

项目级插件使用 DSH Bundle 格式。把 Bundle 放在 DSH 已登记工作区根目录下的 `.dsh/.alps-dsh/`。该目录可以本身就是一个 Bundle，也可以包含多个一级子目录，每个子目录提供一个 Bundle。

```text
my-project/
  .dsh/.alps-dsh/
    my-tool/
      package.json
      cordis.patch.yml
      index.js
      client.js
```

## 按原生文档编写

```json
{
  "name": "@local/my-tool",
  "version": "1.0.0",
  "type": "module",
  "engines": { "dsh": ">=0.2.2-rc.3 <0.2.3-0" },
  "exports": { ".": "./index.js", "./client": "./client.js" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "immediately": true,
      "inject": ["@deepseek-ai/dsh-client-ui-sidebar-right"] }
  }
}
```

```yaml
- insert:
    - id: my-tool
      name: '@local/my-tool'
      config: {}
```

Host 沿用原生 `apply(ctx, config)`、`inject`、`Config` 和 `ctx.effect()`。在 `dsh-doc` 里查工具定义、提示词贡献、事件和服务接口。在自己的 Host 代码里用 `ctx.tools.register()` 注册工具，用 `ctx.systemPrompt.section()` 补充使用说明。工具执行和原生命令处理器可从其调用参数获取 Agent，用 `agent.inject()` 把具体内容送到该 Agent 的下一步。

Client 沿用标准 `./client` 导出和 `window.__ModuleLoader__.load()` 产物。通过 `ctx.sidebarRightTabs.register()` 注册类型和 `guide`，然后用 `ctx.slots.inject()` 与 `ctx.slots.register()` 注册 `sidebar.right.pane.tab` 的内容。同一个 `id` 用于关联类型与内容。业务代码和资源仍由项目维护。

## 启用和迁移

1. 打开「设置 → alps-dsh」，确认「项目级插件」已打开。
2. 打开目标工作区的会话。DSH 自动加载此项目的插件，AI 可以直接使用已注册的工具，项目标签页出现在右侧栏的 `+` 列表中。
3. 把旧 Bundle 放入项目目录，用原有的 Host 和 Client 入口验证工具、说明及界面。把 Host 的项目根解析改为会话归属，移除从全局安装路径推导工作区的代码。确认项目入口可用后，可移除旧 Profile 安装。
4. 改动后可在右侧栏的「更多工具」中选择「重新加载项目插件」。关闭设置里的总开关会卸载项目插件。Host 的 ESM 静态依赖仍遵循 Node 缓存规则，改动入口依赖后可能需要重启 DSH。

## 当前版本的范围

- Host 使用已登记工作区和会话原始目录识别项目。工具、提示词等支持 Agent 作用域的原生服务会按会话隔离。其他 Host 服务的范围以 DSH 原生契约为准。项目插件代码在同一个 Node 进程里以宿主权限运行。Agent 作用域隔离注册的能力，操作系统权限由宿主进程决定。
- Patch 支持包内 Host 入口、普通配置和内联 `cordis:group`。应用于当前项目 Bundle 的条目。`cordis:include`、任意外部 Loader 条目和 Profile 级覆盖尚未接入。加载器会检查宿主版本和平台：`engines.dsh` 写成 `>=0.2.2-rc.3 <0.2.3-0` 这样的范围，写死单个预发布版本会在宿主升级后被拒绝加载。
- Client 在前台会话注册四个原生右侧栏插槽，包括标签页内容、标题、指南卡片及标签页菜单。暂时使用单文件 Client 产物。独立构建的 chunk、包资产出口和通用页面级插槽尚未接入。
- 原生右侧栏类型在页面内共享。标签页种类应使用自己的包名前缀。切换会话会重建项目 Client 注册，标签布局由 DSH 保留。有未保存的草稿时，项目插件需要自己持久化草稿。

## 加载失败

单个 Bundle 的加载失败会显示在右侧栏的「更多工具」中。Host 遇到同一版本的失败会停止自动重试。修改插件后打开会话，或选择「重新加载项目插件」重试。若桌面渲染进程反复退出，可关闭「设置 → alps-dsh → 项目级插件」排查。项目插件与 DSH 在同一进程运行，原生进程崩溃无法由 JS 异常处理捕获。

## 测试

`pnpm run check` 运行整包检查。`pnpm run test:project-plugins-host` 使用当前安装的 DSH 运行两个同名 Bundle 的隔离测试。测试在临时目录中核对自动加载、原生工具、提示词、来源校验和卸载。
