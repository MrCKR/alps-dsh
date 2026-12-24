# Windows 10 19045 · G9N9N `18D1:9450 / REV 011B` 专用驱动可行性

**2026-12-23 更新**：[方案 C 四方向实机对照](../README.md#研究记录隔离条件下的四方向对照)已在这台电脑上得到 402 目标遥控器的 ↑↓←→ 真实按下和松开。它走 Windows 蓝牙诊断事件，不是 `COL02` 读完成、WinRT HID 授权或新驱动。下文关于默认配置和专用驱动的限制仍适用。

2026-12-22 · **设备定位及报告转换验证通过；暂不安装驱动。** 未核实第三方 UMDF 驱动能在保留系统 BLE HID 功能的同时，仅对这支遥控器取得 `1812` 的有效服务句柄并收到 Report 2 原值。缺的是这一步的支持依据，不是按键码表。本轮没有安装 WDK、加载新驱动、修改配对或更改蓝牙日志配置。

## 实机描述符与回放对照

Windows 10 19045，`Get-PnpDeviceProperty` 返回的实例关系和 `DEVPKEY_Device_Stack`（按系统给出的顺序列出，不推断未公开的内部调用）：

| 节点 | 驱动包 | PnP 栈 |
|---|---|---|
| HID 服务 `1812` | `hidbthle.inf` | `mshidumdf → WudfRd → BthLEEnum` |
| 消费控制集合 `COL02` | `hidserv.inf` | `mshidumdf` |
| 同设备 ATVV 语音服务 `AB5E0001` | `bthleenum.inf` | `UmPass → BthLEEnum` |

2026-12-22 18:34 复核：在 Windows 10 Pro `19045.7807` 上从 `COL02` 沿同一设备容器向上定位，实际 `1812` 服务节点属于 **HIDClass** 而非 Bluetooth 设备类。`DEVPKEY_Device_DriverVersion` 和 `Win32_PnPSignedDriver` 均返回 `10.0.19041.5848`，驱动包为 `hidbthle.inf`，签名者 Microsoft Windows。该版本是服务节点的驱动包版本，并非系统构建号或适配器固件版本。

服务节点和 `COL02` 都有含 `VID&0218D1_PID&9450_REV&011B` 的硬件 ID；蓝牙地址在实例 ID 中，不在相应的硬件 ID 中。语音和 HID 是同一物理设备的两个服务；HID 服务下实测有 **5 个集合**，不仅有 `COL02`。所以这台机器上能按实例精确选择目标，但不能假定替换 `1812` 的功能驱动只影响普通键。

本机 `pnputil /enum-devices /instanceid … /drivers` 只读列出的另一个候选分别为 HID 服务的 `bthleenum.inf`（`GenericATTService`）和 `COL02` 的 `input.inf`（`HID_DEVICE`）；这两个都是更宽泛的匹配，未显示 `011B` 专用修复包。未切换驱动。[Microsoft Update Catalog](https://www.catalog.update.microsoft.com/Search.aspx?q=VID%260218D1_PID%269450) 按 BLE VID/PID 查询未返回匹配，不等于所有 OEM 渠道都没有相关固件或驱动。

描述符回放模式只以零数据访问权限打开目标集合，用 [HidD_GetPreparsedData](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidsdi/nf-hidsdi-hidd_getpreparseddata) 取得当前系统的解析数据。该模式不发起按键读取或写入。测试输入来自此前 Linux 获取的 14 对样本，以 ↑ 为例：

| 本地缓冲区 | 用途 | 实测结果 |
|---|---|---|
| `42 00` | 实体 GATT 通知值，不含 ID | 两字节，来自 Linux 实测 |
| `02 42 00` | 只补报告 ID，再用 [HidP_GetUsages](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidpi/nf-hidpi-hidp_getusages) 解析 | 全部 28 条返回 `HIDP_STATUS_INVALID_REPORT_LENGTH` |
| `02 42 00 00` | 补 ID 和末尾零，再解析 Consumer 页与 Button 页 | 按下 14/14、松开 14/14 正确；额外 Button 为 0 |
| `02 42 00 00` / `02 00 00 00` | 用 Windows 描述符独立执行 [HidP_SetUsages](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidpi/nf-hidpi-hidp_setusages) 和 [HidP_UnsetUsages](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidpi/nf-hidpi-hidp_unsetusages)，不向设备发送 | 反向编码与转换结果 28/28 逐字节相同 |

**这不是在线收键测试。** `HidP_GetUsages` 对本地缓冲区的返回值不能证明 Windows 内置蓝牙驱动也在这个位置丢包。该转换只对来源与类型已确认、且至少有两个真实值字节的输入成立。不能把缺少数据的通知头补成 `00 00`；没有值就没有按下或松开证据。

### 第三个数据字节的实际用途

在同一 `COL02` 上，依据 [HIDP_BUTTON_CAPS](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidpi/ns-hidpi-_hidp_button_caps) 给出的 usage 范围逐个在本地编码并回读。以下掩码表示相对于空报告发生变化的位，不包括开头的 Report ID，也不是原始 `2A4B` 描述符：

| Report 2 页 | 往返成功 | 三个数据字节的变化掩码 |
|---|---:|---|
| Consumer `000C` | 668/668 个正值 | `FF 03 00` |
| Button `0009` | 10/10 个编号 | `00 00 0F` |

Button 1…10 编码为 `01`、`02`、`03`…`0A`，不是位图。另用 14 个实测普通键 × 11 个 Button 状态（包括未按）做本地组合验证，154/154 均保留独立的 Button 值，单独释放 Consumer 不会释放 Button。仅在已确认没有附加 Button 时才可补零，不能把第三字节一律删掉。本机 011B 的原始输入与直接 HID 读取兜底分支据此修正；通道没有交付可用数据时不推断按键。

**驱动判断**：[IOCTL_HID_READ_REPORT](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidport/ni-hidport-ioctl_hid_read_report) 描述的是 HIDClass 向微型驱动取已检索的输入报告，并不承诺把原始 GATT 值交给第三方。[微软针对键鼠 HID 的厂商指引](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/keyboard-and-mouse-hid-client-drivers#driver-guidance)不推荐在 HIDClass 和传输微型驱动之间加过滤器；该指引不是 Consumer Control 的绝对禁令，但不能当成共享 `1812` 的依据。结合已查的 BLE 传输指引和本机结果，目前不建议在日用机上试装未经验证的过滤驱动。

### 原始 Report Map 已复核

2026-12-22 第二次临时直通，在同一支样机上通过 BlueZ `ReadValue` 读 `2A4B` 两次，均为相同的 214 字节。[脱敏样本](011b-report-map.json)保留原始 Map、七项 `2908` 引用及 SHA-256，不含设备地址、音频或配对密钥。声明 `002A` 的引用 `002D = 02 01` 唯一指向 Report 2 Input。Map 偏移 87 的 `81 00` 对应 16 位 Consumer，偏移 107 的 `81 40` 对应 8 位 Button，二者均为 Data / Array，后者允许 Null State。**实际字段是 8 位，掩码 `0F` 只反映 1…10 的变化范围。** 因此声明 3 字节而此前单键通知仅 2 字节的差异已由设备自身数据证实，无需再从集合最大长度推断。蓝牙按键通知和 Map 是同一支设备分两次采集的，不是同一时段的抓包。

在仓库根目录运行 `node src/modules/tv-remote/driver/report-map.mjs --measured` 可校验摘要、报告引用并回放。其他候选固件可用 `node src/modules/tv-remote/driver/report-map.mjs "完整 2A4B 十六进制字节串"`，参数只填实际十六进制字节对，允许空格、冒号或短划线分隔。该工具不打开设备，仅统计 Report 2 的 Input 位数（含常量填充，不含 ID），不做完整 HID 语义校验。参见[可转发厂商的技术单](vendor-report.md)。

## 全部报告引用与 Windows 解析结果对照

2026-12-23 12:42，同一已配对 011B，系统默认策略。用 `node src/modules/tv-remote/driver/report-map.mjs --references` 按 `(ID, Input/Output/Feature)` 分组核对两次实测相同的 214 字节 Map 和已留存的 7 个 `2908` 值。随后在同一设备的五个集合分别取 `HidD_GetPreparsedData`。每个句柄均为零数据访问权限、共享读写；对各个存在的报告类型遍历 0–255 的编号，调用 `HidP_InitializeReportForID` **只初始化本进程内存**，不读键鼠状态或传输任何输入、输出和特征报告。检查前核对同一父链、容器和设备修订号。临时编译目录已清理。

| Windows 集合 | 用途 | Windows 可初始化 ID（含 ID 的集合最大字节数） | 留存 `2908` 描述符 → 引用值 |
|---|---|---|---|
| COL01 | 0001:0006 | Input 01 (9)、Output 01 (2) | 0029 → 01 01、0030 → 01 02 |
| COL02 | 000C:0001 | Input 02 (4) | 002D → 02 01 |
| COL03 | 0001:0002 | Input 03 (5) | 0034 → 03 01 |
| COL04 | FF01:0001 | Input 1E (21) | 0038 → 1E 01 |
| COL05 | FF80:0000 | Input 05 (21)、Output 05 (21) | 003C → 05 01；没有 05 02 |
| 无对应字段 | — | 五个集合均无 Input 06 | 0040 → 06 01 |

Map 中 7 个 `(ID, 类型)` 有 6 个与引用相符。Windows 可初始化的编号和类型与 Map 相符；`0040` 指向的 Input 06 没有成为另一个可读的 Windows 集合。采集的范围未包含该声明的全部属性，不能断言 `0040` 应直接改为 `05 02`，也不能向推测的 Output 发送数据来试错。**这项差异与普通键 Report 2 长度差相互独立**。即使在离线对照中假设把该项改为 `05 02`，Report 2 仍声明 3 字节；没有因此获得 14 键交付能力。

## 实体按键对照：原生异步读取

**Raw Input 设备归属核对**（2026-12-22 18:39）：只查询 [GetRawInputDeviceList](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getrawinputdevicelist) 和 [GetRawInputDeviceInfoW](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getrawinputdeviceinfow) 元数据，不注册或读取键鼠输入。Windows 列出的 `18D1:9450`、`000C:0001` 目标恰好一个，`RIDI_DEVICENAME` 与核验过的 `COL02` 设备接口路径完全相同（忽略大小写），版本 `011B`；其预解析数据返回 `InputReportByteLength = 4`。另以共享读取打开这个路径，[HidD_GetNumInputBuffers](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidsdi/nf-hidsdi-hidd_getnuminputbuffers) 返回新句柄的队列容量为 32 份，未调整。该数值不是已接收报告数。由此可排除当前枚举不到该集合或路径不一致，但不能证明任何按键值已交付。

2026-12-22，Windows 10 19045。独立进程用共享读权限打开已核验的 `COL02`，按集合声明长度投递一个异步 [ReadFile](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-readfile) 请求。用户在测试期间逐个短按 ↑、↓、←、→，结束后以 [CancelIoEx](https://learn.microsoft.com/en-us/windows/win32/api/ioapiset/nf-ioapiset-cancelioex) 取消未完成请求，等待结果后释放句柄。该程序不轮询快照、不操作麦克风和键鼠、不向 DSH 分发动作。同期通过现有插件的计数差核对按键是否落在窗口内。

| 电脑本地时间 | 402 缺键值报告 | 插件成功读取快照 | 直接读取完成 / 错误 | 主动取消 |
|---|---:|---:|---:|---:|
| 16:31:31–16:32:28，桌面 | 94 → 102 | 148 → 158 | 0 / 0 | 1 |
| 16:33:48–16:40:30，记事本 | 102 → 110 | 158 → 158 | 0 / 0 | 1 |

第一组发现 Windows 桌面进程是 DSH 的启动祖先进程，旧实现将其当作 DSH 前台，导致快照查询继续。已将前台、唤起与最小化的窗口判定收紧，排除资源管理器、终端和无关 Electron 应用。第二组在**没有新增快照读取**时同样收不到任何完成报告，两组 `consumerReports`、`snapshotHits` 和 `decodedKeys` 均为 0。表中的 0 份完成报告不同于「收到值为零的松开包」。未完成请求是由测试主动取消的，并非设备报告错误。空闲窗口没有对应通知，不列作负样本。

**决定**：不把独立读取器并入运行时，不为本机开发只镜像 `COL02` 已完成读取的驱动。两个读者都没有拿到可转换的数据。没有证据证明具体丢包位置，也没有证明所有传输层方案都不可行。下一个有区分度的验证是同硬件、同系统下，供应商提供的符合描述符长度的固件或样机能否在 `COL02` 交付可归属的完整按下和松开；不把仅有通知头或离线回放当作通过。

### 快照返回长度

2026-12-22 18:29–18:31，Windows 10 19045.7807，精确匹配该 `011B/COL02` 共享设备。本机 [IOCTL_HID_GET_INPUT_REPORT](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidclass/ni-hidclass-ioctl_hid_get_input_report) 两次成功，但 `DeviceIoControl` 的返回字节数均为 **1**。按接口要求由调用方设置首字节 `02`，其余三字节分别预填 `A5`、`5A`，返回后均未改变。用 `HidD_GetInputReport` 交叉验证时同样返回成功而数据区未改变。新版守护进程的同一读取函数用 `FE FF FF` 哨兵再次确认 `received=1 usable=False payloadUntouched=True`。

这些是按需查询，并非同时按住实体键的抓包。此前表格里的「成功读取快照」只表示旧接口返回成功，没有记录字节数，不能追认其返回了多少字节，尤其不能把预置的零当成收到松开。现在检查真实返回长度，先验证 ID 与两字节 Consumer 是否齐全，再按报告格式核对；只有 ID 不构成输入。未观察到按下时不能把这轮读数作新的实体按键失败样本。

### WinRT HID 与 Win32 读取不是同一权限判定

在同一台机器上，用 `HidDevice.GetDeviceSelector(0x0C, 1, 0x18D1, 0x9450)` 枚举，再限定同一个蓝牙地址、`REV 011B` 和 `COL02`，唯一命中。对该 HID 接口的 `DeviceAccessInformation.CurrentStatus` 实测为 **`DeniedBySystem`**。检查至此停止，没有打开设备或请求改变权限。该结果独立于此前 `1812` GATT 服务被拒绝的结果。

微软 [WinRT HID 的不可访问用法表](https://learn.microsoft.com/en-us/uwp/api/windows.devices.humaninterfacedevice?view=winrt-19041#inaccessible-usages) 明确列出 Consumer 页 `0x0C` 的全部用法，并说明不可访问的集合仍可能出现在枚举中。[GetInputReportAsync(2)](https://learn.microsoft.com/en-us/uwp/api/windows.devices.humaninterfacedevice.hiddevice.getinputreportasync?view=winrt-19041) 需要先以读取权限打开集合。因此不把它作为本机 Win32 快照的备用接收器；能通过 Win32 共享打开 `COL02` 不表示 WinRT 能打开，更不能据此宣称 Win32 读取本身被禁用。其余 4 个集合为键盘、鼠标、`FF01/0001`、`FF80/0000`，不是 `0C/0001` 的替代入口。

## 复验（开发检出，非插件运行依赖）

从仓库根目录启动，PowerShell 7；仅编译时需要现有 MSVC x64、Windows SDK。默认模式不访问设备。`-Address` 使用本机已配对遥控器的 12 位蓝牙地址，无冒号。检查时不打印地址、容器 ID 或实例路径；请勿分享包含个人地址的命令历史。

```powershell
# 不打开设备：跑模拟身份异常测试与本地转换测试
node --test src/modules/tv-remote/driver.test.mjs
pwsh -NoProfile -File .\src\modules\tv-remote\driver\check.ps1

# 只查 PnP（不编译），然后可选使用本机描述符比对
$remote = Read-Host 'Remote address (12 hex digits)'
pwsh -NoProfile -File .\src\modules\tv-remote\driver\check.ps1 -Address $remote -InventoryOnly
# 仅在本地内存检查同一设备 5 个集合的报告 ID 和类型，不读取或发送设备数据
pwsh -NoProfile -File .\src\modules\tv-remote\driver\check.ps1 -Address $remote -ReportInventory
pwsh -NoProfile -File .\src\modules\tv-remote\driver\check.ps1 -Address $remote

# 可选：真实 COL02 接收，1–900 秒。仅在本机用户同意后运行。
pwsh -NoProfile -File .\src\modules\tv-remote\driver\check.ps1 -Address $remote -ListenSeconds 60
# 需要提前结束时，在另一终端执行（仅停止该登录会话本工具的读取）：
pwsh -NoProfile -File .\src\modules\tv-remote\driver\check.ps1 -StopListening
```

看到 `COL02 read queued` 后再操作，4 对有效按下/松开、256 次完成或到期自动结束。`short` / `full` 是携带报告 ID 的已识别 3 / 4 字节帧；错误 ID、未知值、缺字节和非零附加按钮只计入 `unexpected`。`pairs` 只计算完整配对，须对照按键顺序；`win32=0` 只表示无读取错误，不能代表收到按键。普通自动化测试从不启用实机监听。

`check.ps1` 要求唯一的 `011B` 服务节点、同设备 ATVV 服务和 `COL02`，核对地址、父节点、Container ID、硬件 ID、Usage 与就绪状态。多个匹配、设备不在场、型号不符、打开失败均停止，不改用别的设备。`check-report.c` 仅在随机临时目录编译运行，正常或失败时清理本次构建文件。`report2.h` 只接受实测的 14 个使用码及显式松开，穷举 65,536 个值各两种长度；未把其他型号的别名当作本机实测值。没有生成可安装的 INF、SYS、CAT 或证书。

## 两个节点，两种数据

- **BLE 服务层**：[BthLEEnum](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-driver-stack) 实现 ATT/GATT，为远端设备及主服务分别创建物理设备对象（PDO）。[Windows 10 自带 HOGP](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-support-in-previous-windows-versions#gatt-profiles-and-services)，[BLE HID 传输是 HidBthLE.dll](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/hid-transports)，不是经典蓝牙的 HidBth.sys。
- **HID 集合层**：[HIDClass 按顶层集合（TLC）另建 PDO](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/top-level-collections)。[Consumer Control `000C:0001` 可共享](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/hid-architecture#hid-clients-supported-in-windows)指的是集合，不是下层 `1812`。即使驱动能读 `COL02`，也只能从这里拿到已交付的 HID 报告，无法还原上游未交付的值。
- **长度不能单独定因**：[同一支遥控器的 Linux 实测](../README.md#g9n9n-0x011b-普通键实测2026-12-22)中，服务起点 `0023`，值句柄 `002B`，报告引用 `2908 = 02 01`（ID 2、Input），通知值只有两字节，不含 ID。Windows `COL02` 的 4 字节与之口径不同：[InputReportByteLength](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidpi/ns-hidpi-_hidp_caps) 是集合所有输入报告的**最大**长度，含 ID。即使加 ID 后只有 3 字节，也不能凭此断定系统在哪一层丢弃了报告。

## `1812` 的限制与 UMDF 的边界

1. **应用限制有明文，范围有限。** 微软[旧版应用清单 GATT 支持表](https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/how-to-specify-device-capabilities-for-bluetooth#support-for-bluetooth-gatt-services)明确列 `Human Interface Device (0x1812)` 为不支持，页首另指向 Windows 10 清单变更。它不是所有驱动的禁令。[GATT Server 的保留列表](https://learn.microsoft.com/en-us/windows/apps/develop/devices-sensors/gatt-server#restricted-services)只管本机发布服务，不能据此判断远端读取权限。
2. **本机拒绝的是这次服务访问。** [既有 WinRT 记录](../windows-open-source.md#本机新增复核服务存在不等于可以订阅)为未缓存发现成功、访问状态 `DeniedBySystem`，检查处停止，未订阅。[枚举定义](https://learn.microsoft.com/en-us/uwp/api/windows.devices.enumeration.deviceaccessstatus)只说明系统拒绝，未给原因；[微软客户端示例](https://github.com/microsoft/Windows-universal-samples/blob/main/Samples/BluetoothLE/cs/Scenario2_Client.xaml.cs)也分开发现和授权。[Win32 对照](../README.md#g9n9n-0x011b-普通键实测2026-12-22)在打开服务时返回 31，不是注册通知时返回的错误，也不证明与 WinRT 同因。
3. **有通用接口，缺专用契约。** [微软蓝牙栈说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-driver-stack)以心率计举例说明 LE profile driver 使用 LE API。[枚举特征](https://learn.microsoft.com/en-us/windows/win32/api/bluetoothleapis/nf-bluetoothleapis-bluetoothgattgetcharacteristics)可用设备或服务句柄，但 [BluetoothGATTRegisterEvent](https://learn.microsoft.com/en-us/windows/win32/api/bluetoothleapis/nf-bluetoothleapis-bluetoothgattregisterevent)明确要求服务句柄 `hService`，不是 ATT 数字句柄。[UMDF 2.15 起的通用文件句柄](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/wdfiotarget/nf-wdfiotarget-wdfiotargetwdmgettargetfilehandle)只在当前进程有效；文档没有保证该句柄可作 `1812` 的 `hService`，也没有授予共享订阅权。
4. **没有核实同类官方先例。** [微软蓝牙驱动样例目录](https://learn.microsoft.com/en-us/windows-hardware/drivers/samples/bluetooth-driver-samples)只列 L2CAP Echo 和串行 HCI 总线；[WDF HID 示例](https://learn.microsoft.com/en-us/windows-hardware/drivers/wdf/creating-umdf-hid-minidrivers)说明如何实现 HID 微型驱动，未演示读取真实 HOGP 通知。[微软建议 BLE 使用内置传输](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/transport-minidrivers)。[每个设备栈只有一个功能驱动](https://learn.microsoft.com/en-us/windows-hardware/drivers/gettingstarted/choosing-a-driver-model#choosing-a-driver-model-for-a-device-filter-driver)，不能假定再装一个功能驱动就能与原栈并行收键。

## 继续评估的门槛

- **先确认范围**：用[公开设备属性](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-low-energy-overview)区分 `1812` 服务节点和 `COL02`。[硬件 ID](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/hardware-ids)用于匹配驱动包；[实例 ID](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/device-instance-ids)可区分本机同型号节点，但能识别实例不代表驱动包只会匹配这一支。须以服务节点实际报告的 ID 为准，不能把集合的 `REV 011B` 或[经典蓝牙的 BTHENUM / SDP 模板](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/installing-a-bluetooth-device#plug-and-play-ids)直接套给 BLE。若只能泛匹配 `1812`，不推进。
- **再确认数据**：先取得微软或设备厂商对该服务接入与共存的明确支持依据。最低验收为 Windows 原生[通知事件](https://learn.microsoft.com/en-us/windows/win32/api/bthledef/ns-bthledef-bluetooth_gatt_value_changed_event)能归属目标实例和 Report 2，[特征值](https://learn.microsoft.com/en-us/windows/win32/api/bthledef/ns-bthledef-bth_le_gatt_characteristic_value) `DataSize = 2`，实体 ↑ `42 00 → 00 00`、OK `41 00 → 00 00`，重连后仍匹配，ATVV 和其他设备正常。只有通知头、长度或设备匹配均不算成功。
- **签名不等于授权**：纯 UMDF 驱动包也受 [PnP 目录签名要求](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/pnp-device-installation-signing-requirements--windows-vista-and-later-)约束；若另含新内核驱动，Windows 10 1607 起通常还需[微软硬件开发者门户签名](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/kernel-mode-code-signing-policy--windows-vista-and-later-)，开户需 EV 证书。生产按 HLK/WHCP 评估；[证明签名](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-attestation)不能用于面向零售用户的 Windows Update 发布。
