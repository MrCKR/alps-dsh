# Google Web（Gemini 与 Colab）

在「设置 → alps-dsh → Google Web」启用。`geminiWebEnabled` 默认关闭。Host 注册 `gemini-web` 与 Google Web Agent 工具（`gemini_image_generate`、`gemini_video_generate`、`gemini_music_generate` 以及 Colab 工具），Client 在统一设置页挂载账号、媒体接口和 Colab 监控面板，并在右侧栏注册「Google Colab」工作台标签页。本机图片/视频/音乐接口与 Colab 接收接口各自单独启用，默认关闭。

## 连接

1. 使用 Node 24，在默认 npm 全局目录安装 `npm install -g @jackwener/opencli@1.8.8`，在 Chrome 连接相应扩展，登录目标 Gemini 账号。用 `opencli doctor` 检查默认本机守护进程与配置文件。当前桥接层限定 1.8.8，其他版本需重新验证。
2. 在设置页中选择 Chrome 配置文件并填写别名。每个配置文件绑定一个账号。不同 Google 账号请使用不同配置文件。绑定、重新检测和刷新模型不发送测试提问。点击某个模型的「测试生成」才会发送固定算术题并校验答案，可能消耗额度。
3. 在原生模型选择器中选择账号别名下的模型。建议先用 4 Hydrogen。账号默认思考档为低，超时默认 300 秒（包含排队时间）。如需运行 Agent 工具，在账号设置开启模拟工具调用，先在只读会话验证。
4. 切换账号时请使用新会话。登录失效后先回 Chrome 检查账号，再刷新目录。页面或模型变化会阻止旧请求。如果确认需要更换绑定，先解绑再添加。此前的模型 ID 会失效。工具和生成结果不明时先核实，模块不会自动重发。

## 选择运行模式

打开「账号设置 → 运行模式」并保存。旧账号默认保留原通道。切换影响此账号的所有模型，并中断正在等待的请求。网页通道的模型显示名包含 Web Chat 或 Spark。

| 模式 | 提交方式 | 完成条件 |
| --- | --- | --- |
| 流式对话 | 后台页 `StreamGenerate`，支持续接和思考档位 | 实时输出增量并等待流结束 |
| 网页对话（Web Chat） | 官网选择「对话」，每轮新开网页并发送完整上下文 | 等待生成停止且正文稳定后一次返回 |
| 网页任务（Spark） | 官网选择「任务」，由网页处理 `processSession` | 等待唯一任务卡片标记完成且正文稳定后一次返回 |

网页模式要求 Chrome 专用标签页在提交时可见，支持中英文模式标签。模型 ID 来自网页菜单，思考设置跟随官网。请勿在专用页上输入、切换账号或导航。如果网页恢复了草稿，先在 Gemini 保存或清空它。页面显示的正文可能丢失 Markdown 排版。中断时插件会尝试点击停止并释放页面，已提交的云端任务仍可能继续。Spark 可能使用 Google 账号已连接的服务，与 DSH 模拟工具开关无关。

## 生图、生视频与生音乐接入（Agent 工具 + 本机接口）

1. 在「设置 → alps-dsh → Google Web」绑定并启用已登录的 Chrome 账号。文生图默认需要启用 4 Hydrogen，Spark 和图片编辑需要启用 4 Neon；生视频走官网「上传和工具 → 制作视频」入口；生音乐走官网「对话 → 上传和工具 → 制作音乐」入口（Lyria 4）。
2. 如需供 `dsh-image-gen` 或外部脚本通过 HTTP 调用，展开本机生图服务，选择账号并打开开关保存即可。默认 Base URL 为 `http://127.0.0.1:17868/v1`（仅监听本机回环；在 `dsh-image-gen` 新增 OpenAI 兼容渠道时填入该地址与 API Key，模型填 `gemini-web-image`，图生图选标准 multipart）。
3. 启用模块并绑定账号后，DSH 对话中的 AI 可直接调用以下三个与网页参数一致的原生工具（无需手动去网页点选）：

| 工具名 | 对应网页入口 | 支持的网页参数（均与 Gemini 网页端一致） |
| --- | --- | --- |
| `gemini_image_generate` | 制作图片 / Spark | `prompt`（必填）、`aspectRatio`（`auto` / `1:1` / `9:16` / `3:4` / `4:3` / `16:9`）、`format`（`image` 静态原图 / `gif` 动图）、`mode`（`auto` / `chat` Hydrogen / `task` Neon Spark）、`imagePaths`（1–4 张本地参考图用于编辑）、`outputPath`、`profile` |
| `gemini_video_generate` | 制作视频（Veo） | `prompt`（必填）、`duration`（`10s` / `15s`）、`aspectRatio`（`16:9` 横向 / `9:16` 纵向）、`format`（`video` 原生音画 MP4 / `gif`）、`imagePaths`（1–4 张本地首帧/参考图用于图生视频）、`outputPath`、`profile` |
| `gemini_music_generate` | 制作音乐（Lyria 4） | `prompt`（必填）、`duration`（`auto` / `short` 短版 / `standard` 标准）、`vocals`（`auto` / `custom` 自定义 / `vocals` 开启人声 / `instrumental` 纯音乐）、`genre`（`auto` / `custom` 及 17 种流派，支持中英文名称如 `电影配乐`/`cinematic`、`民谣`/`folk` 等）、`format`（`auto` / `audio` / `video`）、`imagePaths`（1–4 张本地参考图）、`outputPath`、`profile` |

生图工具和本机图片接口在提交前发现缺少所需的 Hydrogen 或 Neon 时，会自动刷新同一个账号的模型列表一次，再按原路线判断是否可用。不启用已关闭的模型，不换账号或路线，也不重试已提交的生图。设置里的「重新检测生图状态」也会刷新已保存的生图账号，但不会提交生成。

4. 本机 HTTP 接口同时提供 `GET /v1/models`、`POST /v1/images/generations`、`POST /v1/images/edits`、`POST /v1/videos/generations` 与 `POST /v1/music/generations`（别名 `POST /v1/audio/generations`）：

| 模型别名 | 用途 |
| --- | --- |
| `gemini-web-image` | 根据账号的生图设置处理文生图和编辑 |
| `gemini-web-hydrogen` | 在对话页核对 Hydrogen 后进入制作图片，仅文生图 |
| `gemini-web-spark` | 固定 Neon 网页任务，文生图和多图编辑 |
| `gemini-web-video` | 固定官网「制作视频」入口，支持 JSON（文生视频）与 `multipart/form-data`（带 1–4 张参考图，支持 `duration` / `aspect_ratio` / `format`） |
| `gemini-web-music` | 固定官网「制作音乐」入口，支持 JSON 与 `multipart/form-data`（可选 1–4 张参考图，支持 `duration` / `vocals` / `genre` / `format`） |

网页仅回复文字或生成失败时，图片、视频和音乐分别返回 `NO_IMAGE`、`NO_VIDEO`、`NO_MUSIC`。遇到超时或下载异常，请先核对 Gemini 原对话，避免重复消耗额度。当前音乐卡片的「纯音频」为 MP3，「视频」为 MP4，支持中文曲名和浏览器的重名后缀。

参考图接收 1–4 张 PNG、JPEG 或 WebP（单张不超过 10 MiB，multipart 请求体不超过 32 MiB）；视频与音乐输出允许最多 128 MiB（分别校验 MP4 `ftyp` / `GIF87a/GIF89a` 与 MP3 `ID3`/帧头、WAV `RIFF/WAVE`、MP4/M4A `ftyp`）。Chrome 下载文件均落在当前系统用户的 `Downloads` 目录并经过路径与魔数校验；指定 `outputPath` 时会在校验后原子写入目标路径。本机图片接口兼容 OpenAI 参数边界（`/v1/images/*` 仍保持静态图校验以兼容 `dsh-image-gen 0.13.0`）；GIF、视频与音乐参数可通过 Agent 工具或 `/v1/videos/generations`、`/v1/music/generations` 直接使用。可附 `Idempotency-Key`，同一进程内 30 分钟内拒绝复用，重启后不保留。

工作台上传的参考图和提示词会交给 Google。生图使用独立可见的 Chrome 标签页，涉及 Spark 时也可能使用 Google 账号已连接服务。保留已有草稿，发现草稿时停止提交。请允许 Chrome 自动下载到当前系统用户的 `Downloads` 文件夹，其他路径会被安全校验拒绝。生成结果保留在该目录，工作台可能另行归一化附件。网页完成但下载失败时请先到原任务记录取图。只有本机所有者可以复制或轮换令牌。生成服务的绑定和偏好存于 Profile 下 `alps-dsh/gemini-web-images.json`，密钥种子存放在 DSH 凭据服务中。切换账号或重新绑定后请重新保存生图设置并更新工作台 Key。

## Colab 训练与算力监控

1. 在「设置 → alps-dsh → Google Web」绑定并启用已登录 Google One / Colab 的 Chrome 账号。
2. 展开「Colab 训练与算力监控」，选择账号、设置本机 Webhook 端口（默认 `17869`）、月度预算（CU）、断连与空转告警阈值及是否开启完成后自动断开 Runtime，点击「保存 Colab 设置」。接收服务仅监听 `127.0.0.1`。
3. 在聊天右侧栏打开「Google Colab」标签页：
   - **启动确认**：服务条款、待确认弹窗或无法核对代码单元会显示在任务卡。未提交的任务请在绑定账号中处理后回到面板重新发起。已点击运行的任务先显示「等待首次心跳」，超过设置阈值后显示「启动未确认」。收到运行信号后再失联显示「状态未知」。请核对原笔记本再决定是否重试。接收端监听状态与训练状态相互独立。
   - **重新检查**：有原笔记本链接时，可在任务卡中点「重新检查」，或调用 `colab_status` 并指定 `run_id`。只读检查弹窗和对应运行编号的探针输出，不重跑、不代点同意、不触发自动断开。原笔记本未保存、输出不可读或探针编号不匹配时，无法据此确认运行。无稳定链接时仅提供 Colab 入口。面板定时刷新本地数据，远端持续监控需配置 Webhook。
   - **免穿透浏览器直读**：Chrome 保持登录并打开 Colab 页面时，点击「同步浏览器」可读取剩余 Compute Units、每小时扣速、活跃 Runtime 状态、`ALPS_COLAB_TELEMETRY:` 指标输出及最后 30 行 Python Traceback；发现空转烧钱或任务结束时可直接点击「断开 Runtime」释放运行时。
   - **Webhook 推送（支持后台运行）**：如需关掉标签页使用 Ultra 后台运行，配合公网隧道转发至本机 Webhook 地址，并在脚本环境变量设置 `COLAB_WEBHOOK_URL` 和 `COLAB_API_KEY`。
   - **异常与防烧钱告警**：自动检测心跳丢失（`HEARTBEAT_LOST`）、挂机/完成后未释放（`IDLE_BURN`）、接近 24 小时上限（`RUNTIME_LIMIT`）、高配卡疑似 Drive I/O 卡顿（`IO_BOTTLENECK`）、显存过高（`VRAM_HIGH`）、`/content` 磁盘不足（`DISK_LOW`）、Loss/梯度 NaN（`NAN_LOSS`）以及未挂载 Drive（`NO_DRIVE_CHECKPOINT`）。
   - **一键在工作台发起训练**：可在右侧栏「一键发起训练与起步模板」直接填写训练名称、选择显卡（`T4 / L4 / A100 / H100 / CPU` + High-RAM）、声明需自动安装的 `pip` 依赖、勾选挂载 Google Drive 或完成后打包下载权重到 Chrome 下载目录、勾选自动释放，并在编辑框里粘贴/修改 Python 脚本后点击「一键在 Colab 启动训练」自动新建或打开笔记本注入运行；也可由对话中的 AI 直接调用 `colab_launch` 发起。
   - **AI 联动排障与起步模板**：支持一键将诊断报告和报错插进当前对话输入框；面板与 Agent 工具同时提供通用监控探针、LoRA 微调模板（含本地磁盘 Staging 与断点续训）和 PyTorch AMP 模板，均内置 `ALPS_COLAB_TELEMETRY`、可选 Drive 挂载及异常/结束时 `runtime.unassign()` 自动断开保护。
   - **Agent 工具**：启用模块后自动注册 `colab_status`、`colab_logs`、`colab_template` 和 `colab_launch`，供对话中的 AI 查询训练状态、分析报错、生成模板或直接拉起训练。

偏好保存在 Profile 下 `alps-dsh/gemini-web-colab.json`，Webhook 密钥种子存放在 DSH 凭据服务 `alps-dsh/gemini-web-colab` 中，不会写入配置 JSON。

## 数据与权限

- 向 Google 发送的文本可能包含系统指令、项目代码、对话历史、工具说明与执行结果。流式模式请求临时对话。网页对话和任务模式会将完整上下文提交到普通网页历史，保留期限依 Google 账号和服务政策而定。网页协议可能随上游更新失效，使用前请核对适用条款。
- 只有本机同源 owner 管理请求可修改绑定。账号别名、配置文件 ID、账号摘要、随机绑定 ID 和偏好保存在 DSH Profile 的 `alps-dsh/gemini-web.json`。Cookie 和网页令牌留在 Chrome。该模块不额外落盘保存提示词、网页回答或上游对话 ID。DSH 自身会话日志仍按宿主策略保存。
- 启动和每 15 分钟同步已启用账号，生成时再次校验身份及模型快照。单个配置文件串行，多个配置文件可以并发。账号由模型 ID 确定，不会自动跨账号重试。停用会中止请求、释放专用页面并保留设置。解绑清除该绑定的本地偏好，不影响浏览器登录或 Google 历史。
- 聊天模型只接收文本，图片生成和编辑使用上面的独立接口。依照 DSH 的会话标识和完整消息前缀摘要决定续接。回退、提示词变化、工具变化、压缩、重启或无法确认历史时按当前请求重建。辅助请求不复用主会话游标。工具格式由提示词约定，完整收齐并按本轮工具清单和 JSON Schema 校验，交给 DSH 处理权限与执行。工具调用和网页私有协议均可能变化。

## 从仓库根目录验证

```sh
pnpm run build
pnpm run check:gemini-web
node --test "src/modules/gemini-web/**/*.test.mjs"
pnpm run check
```

在安装版 DSH 的终端中，整包检查会使用隔离的 Electron 进程运行真实 SDK 的禁网测试。未提供 `DSH_NODE_EXECUTABLE` 和 `DSH_INSTALL_DIR` 时跳过这些宿主测试。以下为可选在线测试，需要单独确认可将两次合成请求发送给当前唯一连接的浏览器账号。仅模拟查询结果，不实际调用本机业务工具。

```sh
node src/modules/gemini-web/smoke.cjs --online
# 以下两条使用 4 Neon，分别创建真实网页任务或对话并消耗网页额度。
node src/modules/gemini-web/smoke.cjs --online task
node src/modules/gemini-web/smoke.cjs --online chat
```

2026-12-16 生图回归使用 DSH 0.2.2-rc.5、dsh-image-gen 0.13.0 与隔离凭据。通过工作台生成处理器调用本机接口，Hydrogen 返回 2048 × 2048 JPEG。Spark 参考图任务生成了 2048 × 2048 原图，首次响应等待超时。修正历史步骤和内嵌下载菜单识别后，已从该记录验证下载与附件回读。新编辑请求因已有草稿在上传前停止，未再次实测完整回传。`node --test src/modules/gemini-web/images/*.test.mjs` 可单独运行图片接口和兼容测试，工作台测试需要本机安装 0.13.0，使用合成图片，不访问 Google。

2026-12-15 网页模式回归中，4 Neon 通过网页对话和任务的算术测试。Spark 在收到正文后等待网页完成标记，隔离宿主还通过一次合成库存工具调用和结果回传。生成中取消测试记录到点击停止和本地 ABORTED。网页使用 OpenCLI 操作官网，归因头只由插件发起的 RPC 控制，官网自身的请求头由浏览器和 Google 页面控制。未验证 Google 云端取消、长时间负载或所有模型组合。

2026-12-15 在 DSH 0.2.2-rc.5、OpenCLI 1.8.8 和扩展 1.0.28 环境中，隔离加载构建产物，发现 4 个模型，4 Hydrogen 通过文本和模拟库存工具请求、回传测试。多 Profile 并发与中断采用离线夹具验证。四个思考档的请求编码有离线测试，在线只验证了默认档。Chromium 可能覆盖 User-Agent，额外用 X-DSH-User-Agent 携带同值，未在服务端确认。当前实际 GUI 未重载验证。

协议参考 [gemini2api](https://github.com/xwteam/gemini2api) 与 [Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)。OpenCLI 由运行环境提供，第三方校验依赖的许可证随包分发。
