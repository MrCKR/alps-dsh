# G9N9N 兼容款：Windows 10 普通键开源方案核查

2026-12-22 · **已找到同版本遥控器的成功记录，但在本次核查范围内，没有验证过的现成方案同时满足 Windows 10 19045、`18D1:9450 / HID 0x011B`、不依赖常驻 WSL、不加硬件、不改全局敏感日志且不侵入系统进程。** 以下区分项目自述、本机只读复核和待验证的工程判断。没有安装第三方程序或驱动。

[本机实测](README.md#普通键不响应时)已确认同一支遥控器在 Linux 上发出 14 对按下和松开（Report 2，两字节 Consumer 值）。Windows 的 ATVV 语音可用，但普通键在默认 BthPort 402 中只有通知头，设备归属已确认。**缺的是实际键值，不是码表或设备匹配规则。**

## 本机新增复核：服务存在不等于可以订阅

参考 [MoteDeck 的标准备用通道](https://github.com/HZDavy/MoteDeck/blob/main/apps/windows/motedeck/src/motedeck/chromecast_hid_gatt_windows.py)，只在设备已连接、已配对且名称与地址匹配时，按 `Uncached` 查询 HID 服务。在这台机器上得到：

```text
Connection: Connected
HID 1812 (Uncached): Success count=1
Service handle: 35 (0x0023)
DeviceAccessInformation: DeniedBySystem
```

`0x0023` 与 Linux 验证的 HID 服务起始句柄一致，不是普通键的值句柄 `0x002B`。按[微软 DeviceAccessStatus 定义](https://learn.microsoft.com/en-us/uwp/api/windows.devices.enumeration.deviceaccessstatus?view=winrt-26100)，`DeniedBySystem` 是系统拒绝，不是 `DeniedByUser`。本轮在权限检查处停止，未订阅、未写配置。它排除的是此环境下普通应用直接订阅 HID GATT 的路线，不能由此推断所有驱动都会失败，也不能证明 Windows 在哪一层丢弃了短报告。

## 同类项目的证据

- **[Remote Buddy](https://github.com/zfdang/remote-buddy-windows/blob/main/README.md) · [GPL-3.0-only](https://github.com/zfdang/remote-buddy-windows/blob/main/LICENSE)**。按[输入说明](https://github.com/zfdang/remote-buddy-windows/blob/main/docs/windows-remote-input.md)，G9N9N 主要用 BthPort ETW 402，另接受有来源的 Raw Input / HID。其[同批次记录](https://github.com/zfdang/remote-buddy-windows/blob/main/docs/g9n9n-compatibility.md)明确是 **Windows 11 26300、HID 0x011B、固件 0.0.1**：`0x002B` 上返回 `24 02`、OK `41 00`、松开 `00 00`，与本机 Linux 一致。启动时会准备[系统级蓝牙敏感日志配置](https://github.com/zfdang/remote-buddy-windows/blob/main/src/RemoteBuddy.Platform.Windows/Input/BthPortRegistryHelper.cs)，不能据此认定默认策略也能读到。另有[一台 19045 的记录](https://github.com/zfdang/remote-buddy-windows/blob/main/docs/remote-voice-implementations-comparison.md)：入站完整但出站探测未匹配，未注明同批次及默认策略，和本机恰好是不同问题。
- **[无线麦 1.0.133](https://github.com/ZSTDJan/windows-remote-mic-app/blob/main/README.md) · [GPL-3.0-only](https://github.com/ZSTDJan/windows-remote-mic-app/blob/main/LICENSE.md)**。谷歌遥控器的[接收器说明](https://github.com/ZSTDJan/windows-remote-mic-app/blob/main/apps/windows/rc003/src/ovb_rc003/chromecast_hid_worker.py#L1-L4)明确排除旧 BthPort 跟踪；按[组件声明](https://github.com/ZSTDJan/windows-remote-mic-app/blob/main/THIRD_PARTY_NOTICES.md)及[跨项目对照](https://github.com/zfdang/remote-buddy-windows/blob/main/docs/remote-voice-implementations-comparison.md)，主采集路径涉及系统进程，属高风险，不建议集成。[更新记录](https://github.com/ZSTDJan/windows-remote-mic-app/blob/main/apps/windows/rc003/CHANGELOG.md)另提备用按键驱动，但部分 Win10 环境仍待实测；未核实该驱动在 `19045 / 011B` 上独立收键成功。
- **[MoteDeck 0.4.7](https://github.com/HZDavy/MoteDeck/blob/main/README.md) · [GPL-3.0-only](https://github.com/HZDavy/MoteDeck/blob/main/LICENSE.md)**。[更新记录](https://github.com/HZDavy/MoteDeck/blob/main/apps/windows/motedeck/CHANGELOG.md)所述主采集路径同属高风险；另有[标准 WinRT GATT 备用通道](https://github.com/HZDavy/MoteDeck/blob/main/apps/windows/motedeck/src/motedeck/chromecast_hid_gatt_windows.py)，须能访问 HID 服务 `1812` 并订阅 Report `2A4D`。本机只读复核结果见上；[Win32 对照](README.md#g9n9n-0x011b-普通键实测2026-12-22)打开 `1812` 返回 31。0.4.6 修复的[两字节键码问题 #114](https://github.com/HZDavy/MoteDeck/issues/114)标明 **REV 0110**，不是 `011B`。
- **[VibeMote（MIT）](https://github.com/Tilkmilk/vibe-mote#readme)**。README 的兼容款对照记录了一支 `18D1:9450 / REV 011b` 语音和按键均可用，但没有给出该样机 Windows 构建号以及逐键原始值。项目明确写明：无需管理员的仅是语音路径，普通键依赖系统蓝牙 HID 宿主内的进程注入。它不是能直接用于本机的免侵入驱动。其他蓝牙键鼠可能共用宿主，不建议作为插件依赖。
- **[Remote Buddy Rust（GPL-3.0-only）](https://github.com/jimmieyangcsjs/remote-buddy-rust#readme)** 与 **[chromecast-voice-ime](https://github.com/lucky889889/chromecast-voice-ime#readme)**：普通键仍依赖 BthPort ETW。前者明确说明按键增强影响整块适配器，Windows 10 上的构建和自动化验证不能代替 `011B` 在本机默认策略下的按键实测。后者支持本地转写，解决的不是丢失键值的问题。

[无线麦](https://github.com/ZSTDJan/windows-remote-mic-app/blob/main/apps/windows/rc003/src/ovb_rc003/remote_layout.py)和 [MoteDeck](https://github.com/HZDavy/MoteDeck/blob/main/apps/windows/motedeck/src/motedeck/remote_layout.py)的 B 款 Consumer 码表与[本机 14 键](README.md#g9n9n-0x011b-普通键实测2026-12-22)逐项一致，但两者[有共同上游](https://github.com/HZDavy/MoteDeck/blob/main/apps/windows/motedeck/ATTRIBUTION.md)，不能当成两次独立真机验证。后续只把能归属到目标遥控器、与实体操作对应的完整按下和松开计作收键成功；不从通知次数或时序猜键。

## 开源驱动及替代协议栈

| 项目 | 作用与判断 |
| --- | --- |
| [XiaomiHidMirror](https://github.com/blacklarry/xiaomi-codex-remote-windows/blob/main/README-BLE-DRIVER-TEST.md) | 目标是小米 `2717:32B8 / 00A4` 的键盘集合，只镜像已经完成的 HID 读取。上游明确暂停安装、未验证真机取键。我们的目标是 Consumer Control 集合；若在读完成前已丢包，改设备 ID 没有用。其[只读诊断设计](https://github.com/blacklarry/xiaomi-codex-remote-windows/blob/main/docs/user-mode-gatt.md)可参考。 |
| [微软 vhidmini2](https://github.com/microsoft/Windows-driver-samples/tree/main/hid/vhidmini2) | 适合在没有物理设备时测试 HID 描述符与驱动交互，不提供从真实蓝牙遥控器接收未知字节的能力。已有 DSH 动作路由，不需要先做虚拟键盘。 |
| [BthPS3](https://github.com/nefarius/BthPS3#readme) | 是 PS3 外设的蓝牙 L2CAP 专用驱动，非本遥控器的 BLE HID over GATT 服务驱动，不能按同一种设备套用。 |
| [Google Bumble（Apache-2.0）](https://github.com/google/bumble#readme) | 有自己的 ATT/GATT 协议栈，不需 WSL。但[Windows USB 路线](https://github.com/google/bumble/blob/main/docs/mkdocs/src/platforms/windows.md)需要把适配器交给 WinUSB，不能继续按原方式供 Windows 耳机、键盘和 ATVV 共用。[Realtek 源码](https://github.com/google/bumble/blob/main/bumble/drivers/rtk.py)有 RTL8761BU 支持，查阅版本的 USB 自动匹配表有 `2B89:8761`，没有本机 `2B89:6275`。这不是不兼容的证明，但也不能承诺即插即用；项目自称处在 alpha 阶段。 |

## 工程建议

1. **单适配器且不改系统策略**：保留当前 Windows 语音，不为本问题部署以上项目。优先核实设备供应方是否有修正 Report 2 长度的固件或兼容批次，并要求实际 Windows 端的收键证据；不要按同名型号盲刷固件。现有报告长度差异并不能单独证明该修正足够。
2. **如继续评估专用驱动**：先确认是否有受支持、仅针对目标设备的接收层能读到两字节值。以[微软 HID 分层](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/hid-architecture)区分应用可读的集合与下层传输。以能收到 `42 00 → 00 00`、`41 00 → 00 00` 并保持其他设备正常为最低验证条件，未满足前不开展签名、部署或全键集成。
3. **若允许独立适配器**：Bumble 是可评估的原型路线，优先隔离测试，先验证接收与重连，再验证 ATVV。不对唯一的日用适配器做替换。所有 GPL 项目在此仅作行为对照，未复制、链接或分发其代码。

检索范围：[GitHub 仓库检索：G9N9N windows](https://github.com/search?q=G9N9N+windows+in%3Areadme&type=repositories) 及 [Bluetooth HOGP Windows driver](https://github.com/search?q=Bluetooth+HOGP+Windows+driver+in%3Adescription&type=repositories)，并定向核对项目原始文档、源码与微软文档。不是全站穷举，也未在本机安装对照项目。
