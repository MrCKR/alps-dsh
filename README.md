# alps-dsh

alps-dsh 是对 DeepSeek Harness 的个人改造集合：**一个安装包、一个统一设置入口、多项可独立启停的模块**。在 DSH 中打开「设置 → alps-dsh」管理各个模块。

## 仓库结构

仓库根目录就是正式插件包根目录。开发前先读 [AGENTS.md](AGENTS.md)；项目术语见 [CONTEXT.md](CONTEXT.md)。

- [模块清单](src/shared/modules.js)是模块 ID、运行侧和默认开关的唯一登记处；[模块目录](src/modules/)保存独立的实现、测试与说明。
- [架构说明](docs/ARCHITECTURE.md)说明设置、生命周期和新增模块流程；[用户说明](docs/DETAIL.md)说明现有功能与运行边界。
- [Gemini Web](src/modules/gemini-web/README.md) 可通过 OpenCLI 连接已登录的 Chrome，在 DSH 原生模型菜单中选择账号和模型。默认关闭。
- [企业微信对话机器人](src/modules/wecom-bot/README.md) 通过企业微信智能机器人 WebSocket 长连接与本机 DSH 会话实时双向对话并流式回复。默认关闭。
- [项目级插件](docs/PROJECT-PLUGINS.md)说明如何把工作区自己的 DSH Bundle 交给 alps-dsh 加载。
- [固定版回退引擎](third-party/rewind/UPSTREAM.md)参与构建并随正式包授权分发；根目录的 `vendor/`、`.tmp/` 和 `debug.log` 不参与发布。

## 构建与安装

从仓库根目录运行：

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
pnpm run check
```

整包检查包含模块单测和跨模块回归。需要真实宿主运行时的测试单独执行：改回退引擎或事务记录时跑 `pnpm run test:rewind-host`，改项目级插件时跑 `pnpm run test:project-plugins-host`。构建生成 [Host 入口](index.js)和 [Client 入口](client.js)，不要手工编辑产物。

在 DSH 插件管理中选择仓库根目录安装本地开发包。安装包名为 `@local/alps-dsh`，Host 条目 ID 为 `alps-dsh`。具体步骤见 [本地安装](docs/LOCAL-INSTALL.md)。
