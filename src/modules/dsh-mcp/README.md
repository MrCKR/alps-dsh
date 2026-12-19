# DSH 远端 MCP 服务（`dsh-mcp`）

在「设置 → alps-dsh → DSH 远端 MCP 服务」启停，`dshMcpEnabled` 默认关闭。

启用后在仅本机回环地址 `127.0.0.1:17870`（端口可改）启动标准 **MCP Streamable HTTP** 服务（`/mcp`），并内置 **OAuth 2.1 + PKCE（S256）+ RFC 7591 动态客户端注册（DCR）**，配合免费 **Cloudflare Tunnel** 将自有域名暴露给 `gemini.google.com` 等支持自定义 MCP 的网页/移动端客户端。

## 安全与鉴权

- 仅监听 `127.0.0.1`，不直接暴露局域网/公网端口。
- 所有 `/mcp` 请求均需有效的 OAuth 2.1 Bearer Token；未鉴权请求返回 `401` 与 RFC 9728 `WWW-Authenticate` 发现头。
- OAuth 授权页要求输入在 DSH 设置页实时生成的 **8 位一次性配对码**（5 分钟有效、单次消费、错误超限自动作废）。
- 磁盘（`<profile>/alps-dsh/dsh-mcp-auth.json`）只保存令牌的 SHA-256 哈希，不保存明文 Token 或配对码；支持一键吊销全部授权。
- 文件读写与命令执行严格校验路径归属（解析符号链接，禁止越出允许的工作区目录）。`工作区写入` 与 `终端命令` 分组默认关闭。

## 暴露的工具分组

1. **DSH 会话编排**（默认开启）：`dsh_list_workspaces`、`dsh_list_sessions`、`dsh_read_session`、`dsh_create_session`、`dsh_send_message`
2. **工作区只读**（默认开启）：`dsh_list_dir`、`dsh_read_file`、`dsh_glob`、`dsh_grep`
3. **工作区写入**（默认关闭）：`dsh_write_file`、`dsh_edit_file`
4. **终端命令**（默认关闭）：`dsh_run_command`（限时 45 秒，输出上限 32 KiB）
5. **DSH 原生工具透传**（按勾选白名单）：自动枚举 `ctx.tools` 并清洗 JSON Schema（展开 `$ref`、合并可空 `anyOf`/`oneOf`、补全数组 `items`），默认屏蔽 `run_code`、`ask_user_question`、`cua_run_code` 等内部/交互工具。

## Cloudflare Tunnel 免费穿透步骤

1. 域名托管在 Cloudflare 免费套餐。
2. 安装 `cloudflared`（Windows：`winget install Cloudflare.cloudflared`）。
3. 一次性创建命名隧道并绑定子域名：
   ```sh
   cloudflared tunnel login
   cloudflared tunnel create dsh-mcp
   cloudflared tunnel route dns dsh-mcp dsh-mcp.<你的域名>
   ```
4. 在 DSH 设置页填写公网地址 `https://dsh-mcp.<你的域名>` 并保存（可开启模块托管 `cloudflared`，或独立运行 `cloudflared tunnel run --url http://127.0.0.1:17870 dsh-mcp`）。
5. 在 `gemini.google.com` →「设置 → 已关联的应用 → 添加自定义应用」填入 `https://dsh-mcp.<你的域名>/mcp`，在 DSH 点「生成一次性配对码」并在授权页确认即可。

## 独立测试命令

```sh
node --test src/modules/dsh-mcp/dsh-mcp.test.mjs
```

`pnpm run check` 会自动包含此测试。
