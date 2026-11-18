# alps-dsh

alps-dsh 是对 DeepSeek Harness 的个人改造集合：**一个可安装的聚合插件，一个统一设置入口，多项可独立启停的功能模块**。

## 入口

- [AGENTS.md](AGENTS.md)：并行会话、模块接入、构建与交付规则。参与开发的会话先读这里。
- [CONTEXT.md](CONTEXT.md)：项目术语和模块边界。
- [正式插件目录](plugins/timeline-left/)：源码、测试、构建和安装入口。
- [架构说明](plugins/timeline-left/docs/ARCHITECTURE.md)：配置、生命周期和扩展方式。
- [用户说明](plugins/timeline-left/docs/DETAIL.md)：现有功能与适用范围。

| 模块 | 位置 | 运行侧 |
| --- | --- | --- |
| 运行时间线 | [timeline](plugins/timeline-left/src/modules/timeline/) | Client |
| 跨会话消息 | [session-messages](plugins/timeline-left/src/modules/session-messages/) | Host |
| 会话回退 | [rewind](plugins/timeline-left/src/modules/rewind/) | Host / Client |

## 构建和安装边界

`plugins/timeline-left/` 是现有 DSH profile 链接的目录；包名 `@local/dsh-timeline-left`、加载器条目 `timeline-left` 和当前界面名「我的 DSH」暂时沿用。`alps-dsh` 是整个项目的正式名称。这轮整理不迁移路径或用户设置。

从插件目录运行 `pnpm run build` 和 `pnpm run check`。回退相关变更另外运行 `pnpm run test:rewind-host`。构建产物随包安装，因此 `index.js` 与 `client.js` 纳入版本基线，但不手工编辑。

回退引擎的[固定源码与许可](plugins/timeline-left/third-party/rewind/UPSTREAM.md)随正式包维护。根目录的 `vendor/`、`.tmp/` 和 `debug.log` 是参考或本地工作资料，不参与构建、提交或分发。
