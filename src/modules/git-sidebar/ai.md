# AI 提交消息

先暂存文件，点击 ✧，选择模型并按需修改提交规范和提示词。默认采用 Conventional Commits。点击「保存设置」将选择存入当前浏览器的本地存储，跨仓库共用。点击「生成」使用面板当前值，仅将生成结果填入提交框。关闭窗口会丢弃迟到的结果，已经发出的模型请求仍可能计费。

生成会将暂存差异和提示词写入当前会话日志，并发送给所选模型。先检查敏感内容。暂存差异超过 64 KiB 时会提示分批暂存。生成前会重新校验目录中的模型，模型下架时需要重新选择。

Host 的 `generate(ctx, session, cwd, request)` 需要 `sessionController` 和 `llm`，前者提供 `modelCatalog()`，后者提供 `prepareCall()`。`cwd` 由调用方验证。调用方可提供 `request.signal` 用于断连和卸载取消。每次实际请求通过 `session.append` 记录 `alps/git-commit-request` 日志事件。参照 DSH Desktop NEXT 2.0.24-next 的 `dsh-session-title-llm` 和 `dsh-llm`。

Client 的 `AiButton({ call, onMessage, t, disabled })` 只需要 React。建议以会话和仓库标识作为组件 key。`call` 转发 `op: 'generate'`，`action: 'models'` 返回包含 `routes` 与 `default` 的 JSON 字符串。`action: 'message'` 使用 `provider`、`model`、`prompt`、`convention`、`language`，返回提交消息字符串。

在包根目录运行 `node --test src/modules/git-sidebar/ai.test.mjs`。测试使用临时 Git 仓库和模拟模型，不需要凭据。
