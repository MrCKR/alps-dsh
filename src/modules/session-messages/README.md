# 会话协作

在「设置 → alps-dsh → 会话协作」启用。试用语句为「开两个独立会话，一个只读检查文档，一个按工作区内修改权限补测试，等两边回报」。直接在当前工作区创建普通会话。已有会话无需复制历史，也可指定接收方。

| 工具 | 示例参数 | 结果 |
| --- | --- | --- |
| `session_create` | `{"title":"核对说明","permission":"read-only","message":"检查说明并回报"}` | 新会话 ID、权限、模型和跟踪 ID。省略消息只创建。 |
| `session_list` | `{"query":"说明","limit":20}` | 按最近活动列出工作区内未归档的普通会话，支持 `status`、`created_by`、`offset`。显示可用的权限、模型和思考强度信息。 |
| `session_configure` | `{"session_id":"目标ID","permission":"read-only","provider":"antigravity","model":"gemini-4-neon","reasoning_effort":"high"}` | 修改同一工作区内另一个空闲普通会话，返回修改后的设置。不会发送消息或改变全局默认值。 |
| `session_move` | `{"session_id":"孙会话ID","parent_id":"主会话ID"}` | 移动整个分支，返回原父会话、新父会话和新深度。要移到顶层，用 `"to_root":true` 代替 `parent_id`。 |
| `session_send_message` | `{"session_id":"目标ID","message":"再检查一次","track":true}` | `accepted` 表示原生收件箱已接纳。普通消息默认插话，跟踪任务默认排队。 |
| `session_send_message` | `{"session_id":"发起方ID","reply_to":"消息ID","outcome":"completed","message":"已核对"}` | 仅任务接收方可在对应轮次报告一次，可选 `failed` 或 `blocked`。 |
| `session_wait` | `{"message_ids":["消息ID"],"condition":"all","timeout_ms":30000}` | 等全部或任意一条任务，最多 20 条和 60 秒。传 0 读取快照。 |

`default` 使用 DSH 通用权限，`inherit` 使用发起方的权限，亦可选用已配置的 `read-only`、`workspace-write` 或 `danger-full-access`。权限高于发起方会拒绝委派。`agent_preset` 默认跟随当前会话。自选模型须同时提供 `provider` 和 `model`，可附 `reasoning_effort`。只修改新会话。每轮创建上限 5 个，最多两层。创建后的配置或投递失败会在错误中带上新会话 ID，先核对已有会话。

`turn_ended` 表示收到轮次结束事件，任务是否成功仍需核实。工具只回传主动提交的结果或状态，不提取对话正文。关闭任务通知或指定 `notify_on_complete: false` 可避免主动唤醒发起会话。当前 Host 在内存中保留至多 512 个跟踪任务，容量不足先清理已结束项。开启[工作恢复](../work-recovery/README.md)及「恢复任务等待与回报关系」后，恢复计划会保留任务标识、回报和等待参数。恢复时重新使用原消息 ID，在对应会话领取续行请求后重新关联回报。

## 调整已有会话

`session_configure` 与 `session_create` 共用开关。可单独设置 `permission` 或 `reasoning_effort`，也可同时调整多项。切换模型须配对指定 `provider` 和 `model`。未指定思考强度时尽量沿用原档位，新模型不支持原档位时采用其默认值。指定 `reasoning_effort: "default"` 可恢复模型默认值。模型需在当前 DSH 模型目录中可用。

仅支持其他空闲会话。目标的原权限与新权限都不能超过发起方，且不能改动自动审核或自定义权限的会话。运行中会话不会被中断。设置保存后，下一轮使用新配置。组合写入失败时尝试恢复原设置，如提示部分保存，请核对目标会话。

## 左侧会话树

开启「会话树形分组」后，`session_create` 新建的会话在发起会话下方每层缩进 14px，同级标题对齐。点击箭头按组折叠，点击标题打开对话。鼠标悬停后拖动左侧手柄，放到同级会话的上半行或下半行，分别插入其前方或后方。同一工作区的顶层会话也可排序。拖动不改变父子关系。

右侧保留 DSH 的原生状态。运行中显示空心动画圈，完成未读显示绿点，等待操作显示橙点，失败显示红点。分页临时补出的行使用同类动画圈，遵循系统减少动态效果设置。

下级会话运行时，沿途父会话的展开箭头变为静态蓝色。折叠后徽标显示运行数和下级总数，例如 `5/12`，全部停止后只显示 `12`。统计覆盖子会话和孙会话，不含当前会话；原生子 Agent 的工作归入所属会话，每个会话最多计一次。关闭下级状态汇总后只显示总数，关闭数量显示后仍可通过箭头查看运行状态。原生行的状态栏位置按 DSH 0.3.0-rc.3 适配。

- 通过 AI 工具 `session_move` 调整层级。例如让主会话把一个孙会话移到自己下面，提升后它可以立即再创建下级。工具与 `session_create` 共用开关。
- 同一工作区内的下级会话随分支一起移动。不能移动调用方自己或其祖先，不能移入自己或后代，也不能超过两层。分支正在创建会话或含有不可用的会话时，移动会被拒绝。
- 「移出分组」和「放回分组」只调整展示。归档父会话后，子会话独立显示。手动新建和 Fork 的会话默认独立，原生子 Agent 不参与调整。

`session_list` 的 `created_by` 始终指原始创建者，`parent_id` 和 `depth` 分别表示当前父会话和实际深度。主会话深度为 0，省略 `parent_id`。移动保留会话 ID、历史、模型、文件权限和在途任务的回报对象。

创建顺序、原始创建者、父子关系和折叠偏好保存于本地 profile 下的 `alps-dsh/session-tree.json`。可直接读取第 1 版数据，首次移动后按第 2 版保存，旧版插件无法读取新格式。旧版仅在内存保留的关联无法在重启后自动找回。界面通过 DSH 的侧栏行插槽定位原生会话，在同一列表内用 CSS 排序。当前页缺少的组员由临时入口补齐，原生行出现后自动让位。遇到不兼容的行结构时保留原列表。

从包根目录执行 `node --test test/session-messages.test.mjs test/preferences.test.mjs src/modules/session-messages/*.test.mjs`。隔离测试使用本地夹具，在安装版 DSH 环境还检查 Cordis 注册与卸载。真实 GUI 和实际任务需在交互环境中另行验证。
