# G9N9N 兼容款 `18D1:9450 / REV 011B`：Windows 公开修复核查

2026-12-22 · Windows 10 22H2（19045），保留共享蓝牙适配器和系统 HID。**在下列公开资料中，未核实适用的微软补丁、受支持的短报告兼容设置或厂商签名驱动，也未找到 Windows 11 已修复这一情况的证据。** 不据此建议为普通键升级系统或更换共享适配器驱动。未找到公开说明不等于所有版本都不兼容。

判断标准来自[样机原始 Report Map](feasibility.md#原始-report-map-已复核)和[普通键实测](../README.md#g9n9n-0x011b-普通键实测2026-12-22)：Report 2 Input 声明 3 字节，普通键通知实发 2 字节，两者均不计 ID；第三字节是 Button 字段。待查的是**主机能否处理比该报告声明少一字节的通知并向 `COL02` 交付有效报告**，不是能否发现设备或支持 HOGP。既有测试没有确定 Windows 在哪一层未交付数据。

## KB 和 Windows 更新

- 微软支持站内检索 [HidBthLE HID over GATT report length](https://support.microsoft.com/en-us/search/results?query=HidBthLE%20HID%20over%20GATT%20report%20length) 和 [“HidBthLE”](https://support.microsoft.com/en-us/search/results?query=%22HidBthLE%22)，各核对首屏 10 条。相近摘要分别涉及 Windows Embedded Compact 7 的 USB HID 缺 Report ID、Windows 8.1 系列的蓝牙 LE 内存泄漏。旧文直链返回 404，仅按微软搜索摘要排除，不能据此认定有 Windows 10/11 修复。
- 从[微软版本表](https://learn.microsoft.com/en-us/windows/release-health/release-information)核对 19045 的 [KB5134642（19045.7940）](https://support.microsoft.com/help/5134642)和 [KB5143583（19045.7943）](https://support.microsoft.com/help/5143583)。两份公告的 22H2 部分标注 Windows 10 ESU，未列此项长度修复；后者新增说明是 IIS 安全更新。仅凭 `19045` 不知道样机的累积更新修订号或 ESU 资格。
- 核对 Windows 发布健康信息当时可见的已解决问题：[10 22H2](https://learn.microsoft.com/en-us/windows/release-health/resolved-issues-windows-10-22h2)、[11 24H2](https://learn.microsoft.com/en-us/windows/release-health/resolved-issues-windows-11-24h2)、[11 25H2](https://learn.microsoft.com/en-us/windows/release-health/resolved-issues-windows-11-25h2)。例如 [KB5143899](https://support.microsoft.com/help/5143899) 确实修复了蓝牙配对成功后无法通话，但针对 HFP 免提通话，不是 HOGP 输入。以上是公开摘要抽查，不是历年所有更新或二进制变更清单。

## 哪些微软说明不能当作修复依据

- [Windows 10](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-support-in-previous-windows-versions#gatt-profiles-and-services)与 [Windows 11](https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/general-bluetooth-support-in-windows#gatt-profiles-and-services) 的 GATT 表都列出 HOGP 1.0。两表未承诺对短通知补齐、放行或按特定设备修正；版本号相同也不能证明实现完全一致。[蓝牙硬件指南](https://learn.microsoft.com/en-us/windows-hardware/design/component-guidelines/bluetooth)列出的 Windows 11 22H2 蓝牙 5.3 和 LE Audio 不是此项保证；其中第三方软件指引还建议不要替换系统自带的蓝牙协议配置（“Do not replace inbox profiles”），这是建议，不是对所有厂商驱动的禁令。
- [Initializing HID Reports](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/initializing-hid-reports) 的清零针对调用方按集合要求创建缓冲区，不是蓝牙传输自动补字节的约定。[Troubleshooting HID reports](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/troubleshooting-hid-reports#dropped-hid-reports) 的丢报告对策调整的是环形缓冲区可容纳的**报告份数**，不是每份报告的字节数。两者都未提供让内置 HOGP 接受该短通知的开关。

## 厂商包和后续证据

- Microsoft Update Catalog 按 [G9N9N](https://www.catalog.update.microsoft.com/Search.aspx?q=G9N9N) 和 [VID&0218D1_PID&9450_REV&011B](https://www.catalog.update.microsoft.com/Search.aspx?q=VID%260218D1_PID%269450_REV%26011B) 查询均明确返回无结果。后者是硬件 ID 片段。公开目录文字检索不等于[Windows Update 针对设备的匹配与排序](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/how-windows-selects-a-driver-for-a-device)，不能排除其他 ID、可选包或 OEM 私有渠道。
- Google 的[替换遥控器说明](https://support.google.com/chromecast/answer/10089168?hl=en)面向与 Chromecast with Google TV 或 Google TV Streamer 配对；[固件发布表](https://support.google.com/chromecast/answer/7124014?hl=en)列的是串流设备版本，不是这支兼容遥控器的修订对照表。两页没有给出 `011B` 对应的 Windows 签名包或 Report 2 修复版本。未确认兼容款实际生产商，不能将 Google 主机固件套用于它。

可改变判断的证据：明确列出该长度差和适用系统版本的微软公告，或供应商给出适用硬件修订、修复内容及可核验签名的包。若声称 Windows 11 已解决，至少要有同一遥控器、固件和适配器、注明完整系统与驱动版本的对照，显示 `COL02` 确实交付可归属的按下和松开，重连后仍正常且不影响语音和其他设备。仅有配对、语音可用或离线解析成功不足以验收。此次仅核查公开资料，未访问设备或执行升级测试。
