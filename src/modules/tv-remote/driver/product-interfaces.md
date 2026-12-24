# 011B 普通键：Windows 设备级接收接口核查

2026-12-23 · Windows 10 Pro `19045.7807`，`18D1:9450 / REV 011B`，保留 `2B89:6275` 供 Windows、语音和其他外设共享。**未核实能按设备交付这支遥控器普通键的新增产品接口。** 部分 GameInput 版本有原始 HID 报告支持，但本机系统自带版本未枚举出该 Consumer Control 集合。公开资料与本机设备元数据复核分开列示，未安装运行库或改变系统设置。

判断依据：[样机 Report Map](011b-report-map.json) 中 `02 01` 指 Report 2 **Input**，含 16 位 Consumer 和 8 位 Button；[14 键实测](../README.md#g9n9n-0x011b-普通键实测2026-12-22)的通知值只有两字节，均不计 ID。[增强诊断的四方向结果](../README.md#研究记录隔离条件下的四方向对照)证明按键值到过 Windows 蓝牙入站事件，不证明 HID 已交付，也不符合常驻产品的采集范围。未据此判定具体丢包层。

## GameInput：版本支持和设备匹配是两个问题

1. **系统版本够，不能据此确定运行库。** [微软 FAQ](https://docs.xbox.com/build/core-features/common/input/overviews/input-faq)把 PC 起点列为 Windows 10 19H1，19045 在范围内；Windows SDK 的 v0 与 NuGet 提供的新 API 不同。[GameInputKind 版本表](https://docs.xbox.com/reference/input/gameinput/enums/gameinputkind)显示 `GameInputKindRawDeviceReport` 在 v1 移除、v2 仍无、v3 恢复。不能只看系统构建号或头文件里的枚举常量。
2. **不能简单断言只支持 GIP。** [GetRawReport 说明](https://docs.xbox.com/reference/input/gameinput/interfaces/igameinputreading/methods/igameinputreading_getrawreport)仍写仅 Game Input Protocol（GIP）设备支持；但微软发布的 [Microsoft.GameInput 4.1.327 版本记录](https://www.nuget.org/packages/Microsoft.GameInput/4.1.327#version-34)明确区分 3.0 的 GIP 与 3.4 的 “Added support for raw HID reports”。后者没有承诺所有 HID 用法或畸短报告均可用。`GetRawReport` 取得的是已有 `IGameInputReading` 中的输入，不是独立订阅 BLE 特征。
3. **目标不匹配公开的游戏控制器枚举条件。** [微软设备映射指南](https://docs.xbox.com/build/core-features/common/input/hardware/input-hardware-mapping)列出 XInput 设备，以及 HID `0001:0005`（Game Pad）或 `0001:0004`（Joystick）。[样机的五个集合](feasibility.md#winrt-hid-与-win32-读取不是同一权限判定)里没有这两种；目标 `COL02` 是 `000C:0001`，内部 Button 字段不是另一个顶层手柄集合。即使[独立处理的键鼠](https://docs.xbox.com/build/core-features/common/input/hardware/input-hardware-interfaces)被识别，也不证明同一设备的 Report 2 被识别。此处说的是映射指南的范围，不是所有运行库的排他性清单。
4. **按标识查找不是给设备增加支持。** [FindDeviceFromPlatformString](https://docs.xbox.com/reference/input/gameinput/interfaces/igameinput/methods/igameinput_finddevicefromplatformstring)只查找匹配项；旧版 [FindDeviceFromPlatformHandle](https://docs.xbox.com/reference/input/gameinput/deprecated/interfaces/igameinput/methods/igameinput_finddevicefromplatformhandle) 和 [EnableOemDeviceSupport](https://docs.xbox.com/reference/input/gameinput/deprecated/interfaces/igameinput/methods/igameinput_enableoemdevicesupport) 在 v0 均未实现，返回 `E_NOTIMPL`，v1 移除。不能将已有 `COL02` 句柄交给它们来开启收键。

若有厂商提出 GameInput 适配，先要求它提供可核对的设备路径、运行库版本、`GameInputKindRawDeviceReport` 能力及 **Input ID 2** 的证据。v4 的 [GetInputReportCount](https://docs.xbox.com/reference/input/gameinput/interfaces/igameinputdevice/methods/igameinputdevice_getinputreportcount) 和 [GetInputReportInfo](https://docs.xbox.com/reference/input/gameinput/interfaces/igameinputdevice/methods/igameinputdevice_getinputreportinfo)列出的是**定义**，不是收包数；还得有该设备读数中真实的按下和松开。没有这些证据，不为此引入运行库。

## 本机只读复核

2026-12-23，目标已连接、HID 在线、系统蓝牙诊断参数保持默认。`Windows.Gaming.Input.RawGameController.RawGameControllers` 通过 WinRT `IReadOnlyList` 的 `Count` 属性确认共 0 项。系统目录中的 `GameInput.dll` 文件版本是 `0.2309.19041.7802`。前者只证明本机 WGI 没有把它枚举为原始游戏控制器，后者不是 NuGet API 版本；没有将这两项推论为所有 GameInput 实现均不支持。未安装运行库、未读取外部键鼠输入。

### 系统自带 GameInput 的独立验证

11:17 在同一已连接设备上，用 Windows SDK `10.0.26100.0` 的 `GameInput.h` 编译了[只读检查器](gameinput-inventory.cpp)。只加载 `System32` 的 `GameInput.dll`；先以零数据权限核对真实 `COL02` 路径、VID/PID/REV、用途与缓冲区长度，再用 `RegisterDeviceCallback` 的同步枚举查询 RawDeviceReport、Controller 和 UiNavigation，最后按该物理集合的精确接口路径执行 `FindDeviceFromPlatformString`。不注册输入事件或读取任何键鼠状态。

```text
Control: COL02 live, VID/PID/revision and HID 000C:0001 matched; length=4
GameInput device enumeration: model=0 exact_consumer=0 raw_input_id2=0
Exact COL02 path lookup: HRESULT=0x838A0002 exact_consumer=0 raw_input_id2=0
```

`0x838A0002` 是本机 SDK 的 `GAMEINPUT_E_DEVICE_NOT_FOUND`，不是权限错误。这排除了本机该 API 作为即装即用的目标输入来源，不代表测试过所有版本或其他 OEM 实现。`GameInputCreate` 会按需启动已有的 `GameInputSvc`，未修改其启动类型。该检查不进入插件或普通自动化测试，只有在开发者显式传入 `check.ps1 -Address <目标地址> -GameInputInventory` 时才触发。调用后解除设备回调、释放接口并清理临时编译目录。

### DirectInput 8：能打开同一集合，需与按键实测区分

2026-12-23 11:20–11:23，系统默认策略下，系统自带 `dinput8.dll`（10.0.19041.4522）通过 `EnumDevices` 发现 3 个 Consumer 集合。按 `000C:0001`、VID/PID 及 `DIPROP_GUIDANDPATH` 与已验证的 `COL02` 完整接口路径比对，唯一命中。没有获取键盘、鼠标或其他设备的输入。

- 679 个按钮对象是描述符声明范围的展开，不是 679 个实体键。对 `wUsagePage=12,wReportId=2` 的 14 个实测普通键，`EnumObjects` 命中 14/14、无重复。`SetDataFormat` 仅纳入这些按钮；`GetObjectInfo(DIPH_BYOFFSET)` 在全部 14 个本地偏移上反查正确。
- `DISCL_NONEXCLUSIVE | DISCL_BACKGROUND`、64 项局部缓冲、事件通知与 `Acquire` 成功；三秒只读窗口 `GetDeviceData` 返回成功，按下 0、配对 0。没有确认此窗口发生实体操作，**不算成功收键，也不算按键失败样本**。结束后已解除获取、注销事件并释放资源。没有其他蓝牙外设同时在线，尚无共存实测。
- `check.ps1` 的 `-DirectInputInventory` 只看能力，`-DirectInputShared` 才做三秒非独占读，两者都必须显式指定目标，均不随插件运行。候选通道是否有用取决于实际按下和松开，有枚举和空缓冲并不能证明它能收到 Win32 HIDClass 读取未交付的短通知。

**插件集成**：[DirectInput 接收代码](../direct-input.js)随辅助进程编译，不依赖上面的开发工具。最初的隔离测试在 `EnumDevices` 调用中异常退出，改为显式 stdcall 回调指针、维持委托生命周期并用原生缓冲读初始状态。11:31 和 11:34 分别在独立进程及其工作线程上复测，`14/14 format roundtrip, acquired=1 closed=1 down=0 up=0`。期间既有接收器的按键通知头计数未增加。这只验证了与本机现有 HID 读者共享时能够正常建立和销毁，不能据此推断实际按下是否会被传入 DirectInput。尚未验证真实的耳机、键鼠共存和休眠重连。

### 11:43 新版验键：0/14

用户的实际验键截图为 0/14，显示缺值报头。11:42:38 启动的正式接收器包含 DirectInput 实现，进程已加载系统 `dinput8.dll`。11:43:03–11:43:27 的本地滚动诊断中 `headerOnly` 从 77 增至 116，`remote402Short` 同步增至 116，不把两项相加，也不当作按键次数。`snapshotIncomplete` 从 60 增至 82，`consumerReports`、`snapshotHits`、`remote402Keys`、`remote264Keys` 均为 0。验键期间会隔离业务手势，因此 `decodedKeys=0` 不能独立用于判断原生输入。该版本没有保留 DirectInput 队列和拒收计数，初始化状态已滚出日志；不能从 DLL 加载证明整个窗口内独占某条来源或认定驱动丢包。该次随后两条 `remote-atvv` 听写均收到语音包并产出非空文本，未读取听写内容。

11:47 独立查询同一目标 14 键数据格式：`DIDC_POLLEDDEVICE=0`、`DIDC_POLLEDDATAFORMAT=0`、`DIDOI_POLLED=0/14`，`Poll()` 返回 `DI_NOEFFECT`。不需要强制轮询。即时状态独立调用 29 次成功，未见按下，没有要求用户同步操作，不计为新一轮实体测试。

11:56 的过渡构建在连续 3 次 ID-only 后，针对目标连接的短通知改走 `GetDeviceState`。该版未在原运行进程中激活，不能据此判断收键。后续正式接收已移除此触发方式。

### 原生接口独立接收

- 生产辅助进程不再创建、附加或消费 BthPort 跟踪，不发起随机 UUID 绑定请求或 `GET_INPUT_REPORT`。隔离的历史探测代码在 [legacy-transport.mjs](legacy-transport.mjs)，正式 Host 不导入它，旧探测器来源也不能通过真实 helper 回调。Raw Input 先用 `RID_HEADER` 核对设备，再为所选目标调用 `RID_INPUT`；键盘、鼠标和非目标 Consumer 不读取报告体。
- 选定设备在线时，DirectInput 独立核对本机 `COL02` 路径，不需要 Win32 共享文件读取先成功。常规事件等待通知，前台无录音、没有常规事件时，约每 32 毫秒核对该集合的 DirectInput 状态。重新进入前台、断线、异常或多键冲突后须先回到中性状态。单个方向只能做受限导航，不能用于审批、发送或验键。仅即时读取计数增加时不重写磁盘日志。
- `directReady/directAcquires/directEvents/directRejected/directReads/directHits/directErrors` 分别记录是否已获取、获取次数、缓冲事件条数、拒收次数、即时读取、非零方向采样及错误。无蓝牙跟踪版本的实际 C# 代码在独立进程对本机 011B 完成一次非独占获取与释放，`events=0 errors=0`。该次不要求用户配合按键，没有实物输入对照，不是新的验收结果。运行中的旧辅助进程未被中断或重启，旧进程仍有自己的跟踪会话，不能把构建状态误认为已部署状态。

### 13:06 构建：在同一实物上并行建立输入通道

2026-12-23 13:08 后，用真实配对列表选中唯一处于连接状态、`COL02` 已启用的 011B。在隔离进程中使用正式的无文件启动、设备路径查找、WinRT 连接状态读取、Raw Input、共享 HID 与 DirectInput 及退出逻辑；测试副本排除 GATT 写入、服务订阅、麦克风、窗口操作、操作分发和自动重连，禁止即时采样。原 DSH 进程没有重载。

```text
ready=true online=true raw=true hid=true direct=true
acquires=1 errors=0 events=0 keyEdges=0 warnings=0
shutdownMs=1206 exitCode=0 signal=null
```

说明三个接口能在同一个接收进程内一起打开，控制通道能正常退出，没有被强制终止。**不代表收到按键**，也不代表其他蓝牙设备、ATVV 与新版本实际共存。没有要求用户配合按键。系统已启用目标接口，授权分支不适用。原 11:42 进程的诊断日志不能用于评价这个新构建。

## 其他按设备访问的候选

| 候选 | 公开契约与本机判断 |
|---|---|
| Windows.Gaming.Input.Custom | [自定义工厂](https://learn.microsoft.com/en-us/uwp/api/windows.gaming.input.custom.gamecontrollerfactorymanager.registercustomfactoryforhardwareid?view=winrt-19041)确实能按 VID/PID 注册，[HID 输入回调](https://learn.microsoft.com/en-us/uwp/api/windows.gaming.input.custom.ihidgamecontrollerinputsink.oninputreportreceived?view=winrt-19041)也确实有 `reportId` 和字节数组。但对象是 [HID 游戏控制器](https://learn.microsoft.com/en-us/uwp/api/windows.gaming.input.custom.hidgamecontrollerprovider?view=winrt-19041)，注册参数不含修订号或设备实例，未承诺任意 Consumer 集合都会提供回调。[控制器映射](https://learn.microsoft.com/en-us/windows/uwp/gaming/registry-data-for-game-controllers#button-mapping)用已取得的按钮、轴和开关索引，不是修正 BLE 报告长度的接口。 |
| HIDClass 设置 | [SET_DRIVER_CONFIG](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidclass/ni-hidclass-ioctl_hid_set_driver_config) 明列为系统保留；[SET_POLL_FREQUENCY_MSEC](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidclass/ni-hidclass-ioctl_hid_set_poll_frequency_msec) 控制轮询设备的集合读取间隔；[GET_REPORT_DESCRIPTOR](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidport/ni-hidport-ioctl_hid_get_report_descriptor) 是由微型驱动填回描述符。三者都没有让应用为单台外设覆盖报告定义或放行短包的约定。 |
| HIDAPI / SimpleBLE | HIDAPI 0.15.0 的 Windows 后端按[集合报告长度](https://github.com/libusb/hidapi/blob/hidapi-0.15.0/windows/hid.c#L1045)调用 [ReadFile](https://github.com/libusb/hidapi/blob/hidapi-0.15.0/windows/hid.c#L1151-L1173)，单次查询用 [GET_INPUT_REPORT](https://github.com/libusb/hidapi/blob/hidapi-0.15.0/windows/hid.c#L1402-L1406)，与[已测两条路径](feasibility.md#实体按键对照原生异步读取)相同。[微软明确警告](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/obtaining-hid-reports)连续用快照可能丢报告。SimpleBLE 的 [Windows 后端](https://github.com/OpenBluetoothToolbox/SimpleBLE/blob/e013eb4a16f78cb21456f1b48726956d18fae912/simpleble/src/backends/windows/PeripheralWindows.cpp#L505-L536)用 WinRT 枚举，特征发现遇拒绝就跳过该服务；不能据此把[本机被拒绝的 1812](../windows-open-source.md#本机新增复核服务存在不等于可以订阅)当成可用订阅。 |

## 厂商和同修订案例

- **杰理**：[Koda 的另一支 011B](https://github.com/haroldlabadie/koda/blob/7cb55bdec297d6bfeef0f9696a86e6dd72df3921/docs/hardware-and-protocol.md#L15-L26)读出 `2A29 = zhuhai_jieli`、固件 `0.0.1`。这是排查线索，不是本机芯片鉴定。杰理公开的 [AC63 SDK](https://github.com/Jieli-Tech/fw-AC63_BT_SDK/blob/fdc018de81629e21e594d677cf05f87d288be0f0/README.md)是设备端固件。其语音遥控示例[声明 Report 1、16 个 1 位变量](https://github.com/Jieli-Tech/fw-AC63_BT_SDK/blob/fdc018de81629e21e594d677cf05f87d288be0f0/apps/hid/examples/voice_remote_control/app_remote_control.c#L108-L128)，[按下和释放都发送两字节](https://github.com/Jieli-Tech/fw-AC63_BT_SDK/blob/fdc018de81629e21e594d677cf05f87d288be0f0/apps/hid/examples/voice_remote_control/app_remote_control.c#L347-L379)。示例声明与发送长度相符，不是样机的 Report 2，也不是 Windows 接收 SDK。
- **适配器与电视端**：[Realtek 双模适配器说明](https://www.realmcu.com/en/Applications/Bluetooth-Dual-Mode-Adaptor-HCI)所称 Windows 多连接、多配置文件支持是主机与控制器间的 HCI 方案，未说明 `2B89:6275` 存在供应用并行读取特定 HID 服务的接口，也不能由此确定本机芯片型号。[Google Cast SDK](https://developers.google.com/cast/docs/overview)定义投放发送端和媒体接收端，不是 Windows 对已配对实体遥控器的 HOGP 接收接口。
- **同修订实机**：[Koda 的按键路径](https://github.com/haroldlabadie/koda/blob/7cb55bdec297d6bfeef0f9696a86e6dd72df3921/docs/architecture.md#L22-L35)仍为 BthPort 402。[Remote Buddy 011B 专用分支](https://github.com/bester70/remote-buddy-win011b-sun/blob/e0bb3868727677e258e0474e569828ecb4af89bf/README.md#L120)的「无需额外步骤」指管理员运行时用 BthPort ETW；[备用桥接](https://github.com/bester70/remote-buddy-win011b-sun/blob/e0bb3868727677e258e0474e569828ecb4af89bf/remote-bridge/README.md#L73-L76)要求附加系统进程。二者均不符合本任务，不以其可用键数推断本机默认策略结果。

检索边界：[GitHub 按 G9N9N 和 011B 检索 README](https://github.com/search?q=G9N9N+011B+in%3Areadme&type=repositories)当次返回六项；另四项是 [VibeMote](https://github.com/Tilkmilk/vibe-mote#readme) 以及同样标为 VibeMote 的 [838663302 版本](https://github.com/838663302/vibecoding/blob/adacbf982a1d6c92f215e26bee02c5327d7c2101/README.md#L19-L20)、[luckrootsdy 版本](https://github.com/luckrootsdy/vibe-mote/blob/be820ffc126beeed88af19df2916082d2f12a743/README.md#L22-L23)（普通键涉及系统进程注入），以及 [Linux / BlueZ 实测](https://github.com/lynch5mo/chromecast-remote-linux/blob/2a3354353de1d2b24978a1849f2adc1740d10dbd/README.md#L139)。这不是全站或 OEM 私有渠道的穷举。改变判断需要同修订、同系统默认策略下，能归属到该实例的 `↑ 0042 → 0000` 和 `OK 0041 → 0000`，并有重连及 ATVV、其他设备共存对照；见[原有验收要求](feasibility.md#继续评估的门槛)。
