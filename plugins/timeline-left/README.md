# 我的 DSH

个人 DSH 模块插件。设置入口为「设置 → 我的 DSH」，提供「运行时间线」「跨会话消息」「会话回退」三个模块开关，默认开启。

会话回退基于 gulagala001 的固定版 DSH Rewind 适配：消息旁撤回按钮、原文与可用附件回填、文件备份与冲突检查、撤销撤回。使用同一个会话 ID，回退前由用户在界面中确认。详细用法与恢复范围见 [会话回退说明](docs/REWIND.md)。

跨会话消息仅提供一个工具 `session_send_message(session_id, message)`：向已有普通会话发送文本，空闲时唤醒、忙时排队。接收方看到来源会话 ID 与消息正文，回报仍使用同一个工具。不会自动搬运会话历史、建立任务记录或开启目标模式。返回 `accepted: true` 表示消息已被接收，不表示执行完成。

开关由 DSH 官方设置接口持久化。关闭后释放时间线的界面、会话订阅和相关资源；重新开启后从日志恢复。后续模块复用同一个设置入口。

## 当前模块

运行时间线保留已确认的界面行为：仅在主会话的对话页、正文左侧空间足够时显示；彩色状态点，两行记录，底部轮次与耗时，右下角悬浮箭头；read/edit 分别联动右侧文件与该次修改的差异。

## 开发

```sh
pnpm install --ignore-scripts
pnpm run build
pnpm run check
```

编辑 `src/`，不要直接改 `index.js` 和 `client.js`。这两个文件是生成后随包分发的安装产物。持续开发使用 `pnpm run dev`，不需要替换当前 DSH 服务。

- `src/shared/modules.js`：模块目录，Host schema 和设置行的共同来源。
- `src/platform/`：设置、布尔配置边界及模块生命周期管理。
- `src/modules/timeline/`：时间线的事件、预览、界面和样式。
- `test/`：开关持久化边界、启停调度与时间线回归测试。

增加模块时，只需新增模块实现、共享目录条目和组合入口中的实现映射，同时补充文案与测试。

详细行为见 [插件说明](docs/DETAIL.md)，结构审视、扩展步骤和维护边界见 [架构约定](docs/ARCHITECTURE.md)。

安装包名 `@local/dsh-timeline-left` 和 Host entry id `timeline-left` 保持不变，用于兼容已有安装与配置。
