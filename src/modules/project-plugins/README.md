# 项目级插件

在「设置 → alps-dsh」打开「项目级插件」，打开某个工作区的会话时，DSH 自动加载该工作区自己的 DSH Bundle。项目插件向该项目的会话贡献 AI 工具、提示词和右侧栏标签页，随项目源码一起维护。放置方式、Bundle 写法和迁移步骤见 [项目级插件说明](../../../docs/PROJECT-PLUGINS.md)。

## 本模块做什么

- `discovery.js` 扫描工作区根目录的 `.dsh/.alps-dsh/`。该目录本身可以是一个 Bundle，也可以放多个一级子目录，每个子目录提供一个 Bundle。发现过程只接受普通文件和目录，拒绝符号链接、越界路径、别名和超大文件。
- `runtime.js` 按会话原始目录把 Bundle 绑定到对应 Agent 作用域，缓存扫描结果，并按内容版本号决定是否重建。
- `native-host.js` 用原生 Loader 解析 Bundle 的 patch、把 Host 条目挂到当前 Agent 作用域，并核对宿主版本与平台。
- `host.js` 注册 Client 请求路由，校验来源、请求体和会话归属。
- `client.js` 为前台会话隔离右侧栏服务与四个原生插槽，会话切换时整体撤销注册。
- `client-runtime.js` 在 Client 侧维护扫描状态、失败记录和重新加载入口。

## 运行边界

项目插件代码与 DSH 运行在同一个 Node 进程里，拥有宿主进程的权限。Agent 作用域能隔离注册范围，不能限制文件系统权限。只加载自己维护过的项目 Bundle。

单个 Bundle 的加载失败会显示在右侧栏的「更多工具」中，同一版本的失败不会自动重试。修改项目插件后打开会话或选择「重新加载项目插件」重试。Host 的 ESM 静态依赖遵循 Node 缓存规则，改动入口依赖后可能需要重启 DSH。

## 开发验证

`pnpm run check` 运行整包检查，覆盖本模块的发现与运行时单测。

```sh
pnpm run test:project-plugins-host
```

这条命令使用当前安装的 DSH 运行两个同名 Bundle 的隔离测试，在临时目录里核对自动加载、原生工具、提示词、来源校验和卸载。它需要 `DSH_NODE_EXECUTABLE` 与 `DSH_INSTALL_DIR` 指向正在运行的宿主，和 `test:rewind-host` 一样单独执行，不在 `pnpm run check` 内。
