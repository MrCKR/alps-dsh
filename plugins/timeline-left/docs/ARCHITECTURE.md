# 我的 DSH：结构与维护约定

## 结论

第一版将所有逻辑集中在约 1200 行客户端文件中，适合快速验证交互，但不适合继续添加独立功能。0.2.0 将代码整理为「插件基础层 + 独立功能模块」，只引入当前确实需要的模块目录和生命周期管理，没有引入动态插件市场、通用消息总线或复杂依赖容器。

安装包名 `@local/dsh-timeline-left`、Host entry id `timeline-left`、时间线的会话状态键均保持原值。用户看到的名称改为「我的 DSH」。保留身份可以避免移动已有安装及配置。

## 目录与职责

```text
src/
  shared/modules.js                 模块身份、配置字段和默认值
  host/index.js                     Host Config 校验与官方设置策略
  client/index.js                   组合入口：设置与模块实现表
  platform/
    module-manager.js               根据已接受配置启动/卸载模块
    preferences.js                  布尔配置写入边界
    SettingsPage.js                 统一设置页，仅展示模块开关
    settings.css                    设置页主题样式
    locales.js                      插件基础层中英文本
  modules/timeline/
    index.js                        时间线模块的 Cordis 生命周期入口
    records.js                      会话记录的纯计算与格式化
    session-source.js               当前会话订阅与派生状态
    file-preview.js                 右侧文件路由与单次修改差异页
    TimelineView.js                 运行时间线 React 界面
    styles.css                      时间线和差异页样式
    constants.js                    内部布局与渲染默认值
    locales.js                      时间线中英文本
scripts/build.mjs                   构建 Host/Client，支持 watch 和一致性检查
test/                               模块生命周期、设置写入、时间线回归
index.js / client.js                安装用构建产物，不直接编辑
```

## 设置契约

当前有 `timelineEnabled`、`sessionMessagesEnabled`、`rewindEnabled` 三个布尔开关，默认均为 `true`。不开放宽度、间距、渲染数量等参数。

会话回退的 `runtime: 'both'` 同时连接 Host 与 Client。Host 在官方 `loader/volatile-update` 通知后读取已提交的开关值，串行挂载或卸载内核；Client 复用统一设置镜像。核心源码固定在 `third-party/rewind`，本地适配与许可记录在其中的 `UPSTREAM.md`。格式校验文件作为独立运行资源分发，不合并到 Host 入口，真实 SDK 的入口导入回归会检查这条打包约束。

模块目录的 `runtime` 区分 Client 与 Host。Client 组合入口加载 `runtime: 'client'` 或 `'both'` 的模块；跨会话消息工具位于 `src/modules/session-messages/`，由 Host 入口注册，使用官方工具注册表的条件开关。开关关闭后，新模型步骤不包含该工具，执行时也会再次检查。它复用 Session Controller 的 `prompt(..., mode: 'queue')`，只发送一条带来源 ID 的文本；没有任务数据库、上下文复制或额外目标管理。

Host 的 Schemastery Config 从共享目录生成，字段为 `.volatile()`，因此保存开关时不需要重启整个插件。官方 `configForms` 负责读取、校验、修订和写入；代码不读写用户 profile 的配置文件。

统一设置页遵循 Host 的 `loading / ready / unavailable` 与 `writable` 状态。保存时保持最后被接受的开关值，直到 Host 确认；`false` 返回和异常都会显示失败。相同页面同一时刻只提交一次写入。

初始配置未加载成功时不启动模块；已启动后重连正在加载期间保留最后的模块状态，收到新的有效配置再更新。

## 新增一个模块

1. 在 `src/modules/<id>/` 中实现模块，导出 `inject` 和 `apply(ctx)`。资源应由该模块的 Cordis 上下文拥有。
2. 在 `src/shared/modules.js` 增加唯一 `id`、布尔 `configKey`、默认值及文案键，并补充基础层中英文文案。
3. 在 `src/client/index.js` 的实现表中连接该模块。Host schema 和设置开关行会从同一目录自动生成。
4. 添加模块行为测试、启停清理测试，执行 `pnpm run build` 和 `pnpm run check`。

模块之间不能读写彼此的 DOM、局部状态或浏览器存储。需要共享能力时通过基础层的明确接口提供，不把新模块逻辑加回组合入口。

## 生命周期约束

每个模块由一个子 Cordis fiber 管理。关闭时等待该 fiber 卸载完成，再允许同一模块重新挂载。这样快速开关不会重复注册 slot、字典和会话订阅。

事件监听、slot、注册表、定时器和缓存必须有对应清理路径。React 内定时器和 ResizeObserver 由 effect 清理；运行时资源交给模块上下文。设置页留在基础层，不随时间线关闭而消失。

## 构建与运行

- `pnpm run build`：生成安装所需的 Host 与 Client 入口。
- `pnpm run dev`：监听源码并重新构建；DSH 的客户端 bundle watcher 才能接收到修改。
- `pnpm run check:build`：检查生成文件与源码是否一致。
- `pnpm test`：运行设置、生命周期及时间线回归。
- `pnpm run check`：一致性检查与全部测试。

固定版本 esbuild 仅为开发依赖。安装产物包含现成 bundle，用户安装时无需运行构建脚本。开发环境禁止依赖安装脚本，并使用宿主提供的 Schemastery peer。

## 测试与仍存在的边界

本次测试覆盖默认配置加载、开关即时生效的调度、关闭后卸载、快速关开去重、重连状态、保存拒绝和传输失败、只读设置，以及已有文件/diff 联动、两行布局和空间不足时隐藏等行为。

界面测试目前仍是 React 渲染树与模拟几何契约测试，不能声称覆盖真实 Electron 像素布局。当前安装禁止普通浏览器访问该 GUI，未修改这项限制。

时间线仍会在事件窗口变动时重新折叠已加载窗口，超长会话和高频流式输出的性能需要另做真实数据基准；本次没有把状态算法迁移为增量投影，以免在结构整理中改变已确认的记录语义。

单次差异页保留当前页面内存中的修改片段，刷新后需重新点击相应记录恢复。`(no output)` 等历史展示文本及事件分类语义也保持不变，后续可独立改进。
