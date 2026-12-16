# 文件预览打开方式

在 DSH 右侧文件预览工具栏，HTML 和 HTM 文件显示地球按钮。点击后可选本机已发现的浏览器。Windows 的其他普通文件显示应用选择按钮，可调用“选择其他应用”。原生打开菜单和定位文件操作继续保留。模块不写文件关联和默认应用，在系统选择器中可自行决定是否更改默认应用。用浏览器打开 HTML 会在浏览器中加载本地页面和脚本，请只打开可信内容。

## 集成

- 模块 `fileOpen`，运行侧 `both`，开关 `fileOpenEnabled`。Host 导入 [host.js](./host.js)，依赖 `connection`、`sessionController`、`fs`。Client 导入 [client.jsx](./client.jsx)，依赖 `slots`、`locale`、`remote`、`remote.session`。两个入口均导出 `inject` 和 `apply`。共享清单的 `dsh.client.inject` 需声明 `@deepseek-ai/dsh-client-ui-sidebar-documentpreview` 和 `@deepseek-ai/dsh-api-session-controller`，无需新的运行时安装包。
- 核对 DSH Desktop NEXT 2.0.24-next 随附的 0.2.2-rc.5 契约。`dsh-client-ui-sidebar-documentpreview/src/client/document/contract.ts` 将 `sidebar.right.tab.document.actions` 声明为会话列表插槽，提供 `absolutePath`。`dsh-client-ui-open-in-app/src/client/open-path.ts` 和 `dsh-api-session-controller/src/index.ts` 提供 `canOpenWorkspacePath`、`workspacePathApplications` 与 `openWorkspacePath`。本模块独立注册列表项，卸载时释放注册和待处理的请求。
- 优先使用原生文件关联和 DSH 提供的应用 ID。Windows 关联查询失败或遗漏时，补充 Program Files、Program Files (x86) 和 Local AppData 常见安装路径中的 Edge、Chrome、Firefox、Brave、Vivaldi、Opera、Chromium，以及 Windows System32 里的 OpenWith。非标准安装位置可通过系统选择器选择。
- Windows 补充接口仅接受同源本机 JSON POST，按会话工作区和 DSH 文件系统映射校验绝对路径、真实路径、普通文件类型，拒绝 UNC、越界路径、链接重定向和任意启动参数。浏览器使用单个编码的文件 URL，系统选择器使用单个原始路径。仅向固定路径的程序传递参数，关闭 shell。系统接收启动请求后，模块无法确认页面是否加载完成。

## 测试

在仓库根运行 `node --test src/modules/file-open/file-open.test.mjs`。整包 `pnpm run check` 通过现有模块测试通配符收集。测试模拟原生应用关联、Windows COM 异常、进程启动、路径校验和模块卸载。真实启动与桌面显示另行验收。
