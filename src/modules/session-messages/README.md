# 会话协作

在「设置 → alps-dsh → 会话协作」启用。试用语句为「开两个独立会话，一个只读检查文档，一个按工作区内修改权限补测试，等两边回报」。直接在当前工作区创建普通会话。已有会话无需复制历史，也可指定接收方。

| 工具 | 示例参数 | 结果 |
| --- | --- | --- |
| `session_create` | `{"title":"核对说明","permission":"read-only","message":"检查说明并回报"}` | 新会话 ID、权限、模型和跟踪 ID。省略消息只创建。 |
| `session_list` | `{"query":"说明","limit":20}` | 按最近活动列出工作区内未归档的普通会话，支持 `status`、`created_by`、`offset`。权限取自摘要，缺少时不猜测。 |
| `session_send_message` | `{"session_id":"目标ID","message":"再检查一次","track":true}` | `accepted` 表示原生收件箱已接纳。普通消息默认插话，跟踪任务默认排队。 |
| `session_send_message` | `{"session_id":"发起方ID","reply_to":"消息ID","outcome":"completed","message":"已核对"}` | 仅任务接收方可在对应轮次报告一次，可选 `failed` 或 `blocked`。 |
| `session_wait` | `{"message_ids":["消息ID"],"condition":"all","timeout_ms":30000}` | 等全部或任意一条任务，最多 20 条和 60 秒。传 0 读取快照。 |

`default` 使用 DSH 通用权限，`inherit` 使用发起方的权限，亦可选用已配置的 `read-only`、`workspace-write` 或 `danger-full-access`。权限高于发起方会拒绝委派。`agent_preset` 默认跟随当前会话。自选模型须同时提供 `provider` 和 `model`，可附 `reasoning_effort`。只修改新会话。每轮创建上限 5 个，最多两层。创建后的配置或投递失败会在错误中带上新会话 ID，先核对已有会话。

`turn_ended` 表示收到轮次结束事件，任务是否成功仍需核实。工具只回传主动提交的结果或状态，不提取对话正文。关闭任务通知或指定 `notify_on_complete: false` 可避免主动唤醒发起会话。当前 Host 在内存中保留至多 512 个跟踪任务，容量不足先清理已结束项。开启[工作恢复](../work-recovery/README.md)及「恢复任务等待与回报关系」后，恢复计划会保留任务标识、回报和等待参数。恢复时重新使用原消息 ID，在对应会话领取续行请求后重新关联回报。

## 左侧会话树

开启「会话树形分组」后，当前版本起由 `session_create` 新建的会话在发起会话下方缩进显示。点击箭头按组折叠，点击标题打开对话。子会话菜单支持定位主会话、移出分组和放回分组。移出只改变展示，创建者与深度限制保留。归档主会话后，子会话独立显示。手动新建、Fork 和原生子 Agent 保持原有行为。

创建顺序、父子 ID 和折叠偏好保存于本地 profile 下的 `alps-dsh/session-tree.json`。旧版仅在内存保留的关联无法在重启后自动找回。界面通过 DSH 0.2.2-rc.5 的侧栏行插槽定位原生会话，在同一列表内用 CSS 排序。当前页缺少的组员由临时入口补齐，原生行出现后自动让位。遇到不兼容的行结构时保留原列表。

从包根目录执行 `node --test test/session-messages.test.mjs test/preferences.test.mjs src/modules/session-messages/*.test.mjs`。隔离测试使用本地夹具，在安装版 DSH 环境还检查 Cordis 注册与卸载。真实 GUI 和实际任务需在交互环境中另行验证。
