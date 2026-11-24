# UI 原型画布参考项目

以 alps-dsh 当前工作流为基准。每页是一个固定比例的游戏或软件屏幕，整个边框应完整可见，越界内容裁切。滚动属于用户设计的容器，在预览和 HTML 里按配置生效。编辑时需要稳定的选中、缩放、嵌套拖放与右键操作，共享草稿供设计会话协作，发布版 HTML 供实现会话读取。[现有 UI 原型说明](../src/modules/ui-prototype/README.md)

## GitHub 仓库概况

Star 数来自 2026 年 11 月 22 日 15:17 左右（北京时间）的 GitHub REST API 响应。许可证按仓库许可证正文或包清单标注。

| 项目 | GitHub Stars | 许可证 | 主要参考点 | 一手来源 |
| --- | ---: | --- | --- | --- |
| Penpot | 62,623 | MPL-2.0 | 屏幕画板、嵌套层级、自动布局、交互预览 | [仓库](https://github.com/penpot/penpot) · [API](https://api.github.com/repos/penpot/penpot) · [许可证](https://github.com/penpot/penpot/blob/develop/LICENSE) |
| OpenPencil | 10,007 | MIT，Cloud 代码按仓库说明使用 Apache-2.0 | 直接操作嵌套图层、HTML 交接、AI 读写与实时协作 | [仓库与授权范围](https://github.com/open-pencil/open-pencil) · [API](https://api.github.com/repos/open-pencil/open-pencil) |
| Onlook | 27,720 | 源码 Apache-2.0，项目素材按仓库说明另行授权 | 运行中的 Web 界面、多尺寸预览、元素级 AI 改稿和独立 HTML 交付 | [仓库与授权范围](https://github.com/onlook-dev/onlook) · [API](https://api.github.com/repos/onlook-dev/onlook) |
| GrapesJS | 26,424 | 核心包 BSD-3-Clause | DOM 子树编辑、iframe 画布、HTML/CSS 导出 | [仓库](https://github.com/GrapesJS/grapesjs) · [API](https://api.github.com/repos/GrapesJS/grapesjs) · [核心许可证](https://github.com/GrapesJS/grapesjs/blob/dev/packages/core/LICENSE) · [核心包清单](https://github.com/GrapesJS/grapesjs/blob/dev/packages/core/package.json) |
| tldraw | 51,529 | tldraw 自定义许可，默认允许开发环境，生产另有试用或商业许可 | 锁定视口、画框重设父节点、选中与吸附 | [仓库](https://github.com/tldraw/tldraw) · [API](https://api.github.com/repos/tldraw/tldraw) · [许可证](https://github.com/tldraw/tldraw/blob/main/LICENSE.md) |
| Excalidraw | 136,092 | MIT | 轻量交互、吸附参考线、框选与协作白板 | [仓库](https://github.com/excalidraw/excalidraw) · [API](https://api.github.com/repos/excalidraw/excalidraw) · [许可证](https://github.com/excalidraw/excalidraw/blob/master/LICENSE) |

## 交互与交付对照

### Penpot

- **屏幕与结构。** Board 支持设备尺寸预设、父子嵌套和内容裁切。一级画板默认在 View mode 中作为独立屏幕，内部画板默认跟随父画板。它提供画框拖拽、边缘缩放手柄、按住 Shift 保持比例、双击进入组、修饰键选深层，以及右键从光标下的重叠图层列表里选目标。移动时支持动态对齐、参考线及像素吸附。[画板和图层](https://help.penpot.app/user-guide/designing/layers/) · [工作区与吸附](https://help.penpot.app/user-guide/designing/workspace-basics/)
- **布局与预览。** Flex/Grid 提供间距、适应内容、填满空间、约束和拖拽调整。Prototype mode 可在画板间设置跳转和浮层，View mode 可测试及分享，并支持演示滚动时固定指定图层。`Fix when scrolling` 证明的是图层固定行为。逐容器独立滚动的编辑与预览规则在此次查阅资料中待核实。[自动布局](https://help.penpot.app/user-guide/designing/flexible-layouts/) · [交互与滚动](https://help.penpot.app/user-guide/prototyping-testing/prototyping/) · [View mode](https://help.penpot.app/user-guide/prototyping-testing/testing-view-mode/)
- **HTML 与协作。** Inspect 提供 HTML/CSS 片段和资产，官方 MCP 支持代理读写设计及生成 HTML/CSS，依赖已连接 Penpot 文件的插件会话。可分享及评论的 View 链接和 alps-dsh 的单文件 HTML 发布件是不同交接形态，后者可直接依据同一模型生成与保存版本。[开发者检查](https://help.penpot.app/user-guide/dev-tools/#inspect-design) · [协作](https://penpot.app/collaboration) · [MCP](https://help.penpot.app/mcp/)

### OpenPencil

- **选中、拖放和布局。** 一级画框内单击先选直接子层，双击逐级深入，Ctrl/⌘ 点击直达最深层。显式的八个缩放手柄、边界吸附和参考线、右键动作与图层树可以直接作为交互参照。拖拽放开时，按鼠标下的 frame 决定父节点，支持用 Space 锁定原父节点。自动布局覆盖 Flex/Grid、间距、内边距和子节点尺寸。[选中和移动](https://openpencil.dev/user-guide/selection-and-manipulation.md) · [画布导航和吸附](https://openpencil.dev/user-guide/canvas-navigation.md) · [右键菜单](https://openpencil.dev/user-guide/context-menu.md) · [画框及图层](https://openpencil.dev/user-guide/layers-and-pages.md) · [自动布局](https://openpencil.dev/user-guide/auto-layout.md)
- **预览与 AI 交接。** `Behaviours and Preview` 记录将真实控件挂到画布选区的做法，预览和 HTML 使用同一 DOM 投影。CLI 支持片段和独立 HTML 专用于交接，文档将 HTML 导出限定为文件模式，视觉还原需用样稿核对。内置 AI、MCP 和可查询的场景树可供代理改稿，官方实时协作覆盖 WebRTC 房间与自托管 Cloud。其编辑画布可自由平移与缩放。公开的 CSS 导入映射记录 `hidden/clip` 映射为 `clipsContent`，其余 overflow 值忽略，因此独立滚动容器的往返保真度需要另测。[预览](https://openpencil.dev/development/behaviours-and-preview.md) · [HTML 导出](https://openpencil.dev/developers/cli/exporting.md#html-export) · [MCP](https://openpencil.dev/developers/mcp-server.md) · [协作](https://openpencil.dev/user-guide/collaboration.md) · [DOM/CSS 映射](https://openpencil.dev/reference/dom-css-mapping.md)

### Onlook

- **运行中的界面与 AI 改稿。** 项目把正在运行的 Web 应用显示在多个设备尺寸的画框里，支持用内联对话指定元素让 Agent 修改，也支持输出独立的 HTML artifact。它适合参考界面选区如何传给 AI，以及如何交付一个可打开的页面。其工作流依赖 Web 呈现，游戏或原生软件的 UI 原型仍需要独立的设计模型。[仓库说明](https://github.com/onlook-dev/onlook#readme) · [发布记录](https://github.com/onlook-dev/onlook/releases)

### GrapesJS

- **实际 DOM 布局。** 核心以 iframe 渲染组件，Device Manager 控制画布设备尺寸，层级管理和 `draggable`/`droppable` 约束能表达合法放置位置。核心命令已有选中、进入子节点、返回父层、移动、缩放和预览，组件拖拽源码也处理参考线。可用设备 iframe 和 CSS 实现整屏裁切及局部 `overflow:auto`，外层固定比例、右键入口和紧凑的工具栏需由宿主产品定义。[组件模型](https://grapesjs.com/docs/modules/Components.html) · [图层](https://grapesjs.com/docs/modules/Layers.html) · [设备管理](https://grapesjs.com/docs/api/device_manager.html) · [iframe 实现](https://github.com/GrapesJS/grapesjs/blob/dev/packages/core/src/canvas/view/FrameView.ts) · [核心命令](https://github.com/GrapesJS/grapesjs/blob/dev/packages/core/src/commands/index.ts) · [拖拽与参考线](https://github.com/GrapesJS/grapesjs/blob/dev/packages/core/src/commands/view/ComponentDrag.ts)
- **交接与协作。** 组件数据提供最终 HTML 和 JSON，画布 View 可加入编辑交互并保持最终输出简洁。官方 Storage Manager 支持本地和远端保存，并建议用项目 JSON 重新编辑，HTML/CSS 输出适合作为发布件。此次查阅的核心文档确认了保存接口，实时协作和 AI 编排应按宿主适配工作量估算。API 给出 `NOASSERTION`，核心包清单与许可证正文确认 BSD-3-Clause。其他 SDK 产品的许可证需独立核对。[组件 Model/View](https://grapesjs.com/docs/modules/Components.html#component-rendering) · [项目保存](https://grapesjs.com/docs/modules/Storage.html) · [包清单](https://github.com/GrapesJS/grapesjs/blob/dev/packages/core/package.json)

### tldraw

- **固定相机和画框。** SDK 明确支持锁定相机、按 `1920×1080` 等边界约束相机，以及完整显示边界的适配模式。Frame 可裁切子图形，绘制/拖入时重设父节点，调整 Frame 时可选择比例缩放子节点，默认 UI 有 Frame 相关上下文动作。吸附参考线覆盖边缘、中心、间距和手柄，阈值按屏幕像素换算，缩小右栏时手感可保持一致。[相机系统](https://tldraw.dev/sdk-features/camera) · [Frame](https://tldraw.dev/sdk-features/frame-shape) · [吸附](https://tldraw.dev/sdk-features/snapping)
- **数据和协作。** Shape 是 JSON 记录，SDK 支持自定义交互和 AI 生成内容预览；`tldraw sync` 负责同步房间，可接持久化后端。局部滚动、Flex/Grid 语义与发布 HTML 将依赖自定义 Shape 或另建导出层。生产部署应按 tldraw 自定义许可核算。[Shapes](https://tldraw.dev/docs/shapes) · [AI 集成](https://tldraw.dev/docs/ai) · [同步](https://tldraw.dev/docs/sync) · [许可正文](https://github.com/tldraw/tldraw/blob/main/LICENSE.md)

### Excalidraw

- **轻量画图交互。** 仓库描述无限画布、撤销/重做和平移缩放，源码可查到 `frameId` 分组关系、命中规则、移动吸附和上下文菜单。公开的输出是 PNG、SVG 和 `.excalidraw` JSON。其框及元素模型适合参考选择、视觉反馈和轻量注释，布局树、页面运行时滚动和 HTML 交付需要独立映射。[编辑器与导出](https://github.com/excalidraw/excalidraw#features) · [Frame 源码](https://github.com/excalidraw/excalidraw/blob/master/packages/element/src/frame.ts) · [吸附源码](https://github.com/excalidraw/excalidraw/blob/master/packages/excalidraw/snapping.ts) · [右键菜单源码](https://github.com/excalidraw/excalidraw/blob/master/packages/excalidraw/components/ContextMenu.tsx)
- **协作。** 官方在线应用提供实时协作、端到端加密、浏览器自动保存和只读分享。集成评估时应分别验证 npm 编辑器与官方应用具备的能力。[官方应用功能](https://github.com/excalidraw/excalidraw#excalidrawcom)

## 与当前原型的对应关系

| 当前需要 | 最接近的参考 | 可借鉴的具体行为 |
| --- | --- | --- |
| 完整的固定比例屏幕 | Penpot Board、tldraw 锁定相机 | 屏幕尺寸/比例属于页面数据，适配缩放属于视图状态。窗口变窄时保持完整边框，越界只影响内容裁切。 |
| 滚动只属于设计内容 | GrapesJS 的 DOM/CSS、OpenPencil 的编辑/预览分层 | 编辑态优先选择和拖放。预览、HTML 对容器应用显式横向或纵向滚动，根屏幕保持固定。 |
| 密集嵌套下选中、调尺寸和拖换父层 | OpenPencil、tldraw | 单击到当前层，提供深选或层级树回退。进入容器和插入其同级之间应有不同反馈。缩放手柄与吸附范围按屏幕尺寸呈现。 |
| 网页式发布与 AI 交接 | OpenPencil HTML/MCP、GrapesJS JSON/HTML | 共享草稿保留结构、注释和稳定 ID。发布 HTML 从指定修订版生成，使实现 AI 能同时读层级、样式和设计意图。 |

以上对应关系是研究判断。现有模块已经具备按页比例、根画布裁切、预览和导出局部滚动、工作区草稿及固定版本 HTML。最值得对照的是 **OpenPencil 的直接操作与 AI 交接、Penpot 的画板与演示流程、GrapesJS 的 DOM 输出边界、tldraw 的几何交互**。本次依据 GitHub 元数据、项目源码及官方文档，桌面手感与各项目的逐容器滚动保真度仍需用同一个样稿实测。[现有模块说明](../src/modules/ui-prototype/README.md)
