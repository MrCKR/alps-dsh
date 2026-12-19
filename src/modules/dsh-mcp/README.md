# DSH 远端 MCP 服务（`dsh-mcp`）

在「设置 → alps-dsh → DSH 远端 MCP 服务」启停，`dshMcpEnabled` 默认关闭。

启用后在仅本机回环地址 `127.0.0.1:17870`（端口与路径后缀可改）启动标准 **MCP Streamable HTTP** 服务，并内置 **OAuth 2.1 + PKCE（S256）+ RFC 7591 动态客户端注册（DCR）**，配合免费 **Cloudflare Tunnel** 将当前 DSH 暴露给 `gemini.google.com` 等远端客户端。

## 核心工作流（两阶段 + 专属只读占位会话）

1. **实例标识与必填后缀**：支持自定义机器名称（如「公司电脑」「家里电脑」）、**必填路径后缀**（默认无后缀，必须填写如 `office` → `/office`、`home` → `/home`，未填写时不对外监听）以及一段给 AI 的识别说明（同步写入 MCP `initialize.instructions` 和入口工具说明）。
2. **两种内置免费穿透模式（免敲命令）**：
   - **已有域名（Cloudflare 命名隧道 · 永久固定）**：设置页内置「一键安装 `cloudflared` → 一键登录 Cloudflare → 一键创建隧道并绑定 DNS」向导，无需手动执行终端命令。
   - **免域名快速体验（Cloudflare Quick Tunnel · 零账号零域名）**：切换模式并保存即可自动获取免费临时 `trycloudflare.com` 公网 HTTPS 地址并自动联动 OAuth 元数据（重启后临时地址会变化）。
3. **与本机 DSH 完全共用同一套工具（`NativeToolRegistry`）**：
   - 在独立作用域与 MCP 占位会话作用域上挂载 DSH `NativeToolRegistry`，不再维护重复的 `dsh_session_*` 或手写文件/终端替身实现，100% 复用「会话协作」模块的 `session_*` 工具与 DSH 原生工具管线。
   - **未激活 MCP 占位会话前**：仅允许 `dsh_mcp_status`、`dsh_mcp_activate` 与同一套 `session_*` 工具（`session_list`、`session_create`、`session_send_message`、`session_wait`、`session_configure`、`session_move`、`session_archive`、`session_unarchive` 及带 `session_id` 的原生只读会话查询工具 `session_event_read` / `session_event_search` / `session_trace` / `session_event_trace`），禁止直接执行工作区文件读写、搜索或命令行工具。
4. **激活并占位 MCP 专属会话（`dsh_mcp_activate`）**：
   - 传入 `cwd` 在目标目录创建新的 MCP 专属会话（未打开过的目录自动注册为工作区），或传入已有 MCP 会话的 `session_id` 重新激活（禁止占用人类普通会话）。
   - 该会话被永久标记为 **MCP 专属只读**：Client 通过 `conversation.composer` 接管底部输入框显示只读监控栏（带「释放占位」按钮），Host 通过 `agent/pre-step` 拦截普通人类发送，即使释放占位后仍永久保持只读供复盘。
5. **激活后实时镜像与无额外人为限制**：
   - 解锁勾选的 DSH 原生工具（`read` / `grep` / `glob`、`write` / `edit` / `apply_patch`、`pwsh` / `job_list` / `job_output` / `job_kill` 及白名单内的其他原生工具），不施加人为超时强杀或小文件上限。
   - 所有调用都在当前占位会话的 `agent` 与 `cwd` 下执行，并通过 `ctx.tools.execute({ log: { turn, step } })` 实时写入该会话时间线，在 DSH 界面以原生卡片呈现；支持 `dsh_mcp_note` 记录阶段意图。

## 独立测试命令

```sh
node --test src/modules/dsh-mcp/dsh-mcp.test.mjs
```

`pnpm run check` 会自动包含此测试。
