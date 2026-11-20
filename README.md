# alps-dsh

alps-dsh 是对 DeepSeek Harness 的个人改造集合：**一个安装包、一个统一设置入口、多项可独立启停的模块**。在 DSH 中打开「设置 → alps-dsh」管理各个模块。

## 仓库结构

仓库根目录就是正式插件包根目录。开发前先读 [AGENTS.md](AGENTS.md)；项目术语见 [CONTEXT.md](CONTEXT.md)。

- [模块清单](src/shared/modules.js)是模块 ID、运行侧和默认开关的唯一登记处；[模块目录](src/modules/)保存独立的实现、测试与说明。
- [架构说明](docs/ARCHITECTURE.md)说明设置、生命周期和新增模块流程；[用户说明](docs/DETAIL.md)说明现有功能与运行边界。
- [固定版回退引擎](third-party/rewind/UPSTREAM.md)参与构建并随正式包授权分发；根目录的 `vendor/`、`.tmp/` 和 `debug.log` 不参与发布。

## 构建与安装

从仓库根目录运行：

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
pnpm run check
```

整包检查包含模块单测和跨模块回归；改动回退引擎或事务记录时另跑 `pnpm run test:rewind-host`。构建生成 [Host 入口](index.js)和 [Client 入口](client.js)，不要手工编辑产物。

安装本地开发包时，从 DSH 插件管理选择仓库根目录。包名 `@local/dsh-timeline-left`、Host 条目 ID `timeline-left` 和用户配置键保持不变，它们是兼容身份，不是源码目录。旧目录安装的迁移见 [本地安装迁移](docs/LOCAL-INSTALL.md)。
