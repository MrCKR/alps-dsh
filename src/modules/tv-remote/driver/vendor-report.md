# G9N9N 兼容款 `18D1:9450 / REV 011B`：请核对 BLE HID Report 2 长度

**请转给固件工程师：这支样机的 Report 2 声明 3 字节，14 个普通键实际按下和松开均只通知 2 字节。** 请核对该硬件版本的发送长度，提供按完整长度发送、保留按钮状态的对照样机或官方修订版本，并在 Windows 10 19045 上验证。已确认长度不一致，尚未证明这就是 Windows 不交付按键的唯一原因。

## 直接从样机读取的字段

BlueZ 在 HID 服务 `0023` 下读取 `2A4B`（声明 `0041`），两次返回完全相同的 214 字节。`2A4D` 声明 `002A` 下的 `2908` 返回 `02 01`，对应 Report ID 2、Input。原始 Report Map 中的完整 Consumer Control 集合如下：

```text
05 0C 09 01 A1 01 85 02 19 00 2A 9C 02 15 00 26
9C 02 95 01 75 10 81 00 09 02 A1 02 05 09 19 01
29 0A 15 01 25 0A 95 01 75 08 81 40 C0 C0
```

| 字段 | 原始声明 | 占用 |
|---|---|---|
| Consumer，页 `0C` | `95 01 75 10 81 00`，Array，范围 `0…029C` | 16 位 |
| Button，页 `09` | `95 01 75 08 81 40`，Array，范围 `1…10`，允许 Null State | 8 位 |

合计 `16 + 8 = 24 bit`，不含报告 ID。Button 是可表示未按下的 **8 位字段**，不是可省略的字段。Windows 离线扫描只看见低四位变化，是因为编号 1…10 均小于 16，并非此字段仅占 4 位。

## 同一支样机的基线（2026-12-22）

- **Linux / BlueZ 在线**：HID 服务 `1812` 起于 `0023`；Report `2A4D` 声明 `002A`、值 `002B`、通知配置 `002C`、Report Reference `002D`（`2908 = 02 01`，ID 2、Input）。14 个普通键逐一短按，14 次按下与 14 次松开均为 **2 字节特征值，不含 ID**。↑ `42 00`、OK `41 00`、返回 `24 02`，松开均为 `00 00`。
- **Windows 在线**：在无新增快照读取时短按 ↑↓←→，蓝牙跟踪增加 8 条缺键值通知，`COL02` 原生异步读取完成 **0 份**。这不是收到了 8 个零值，也不能用通知头推断键值。
- **Windows 离线**：使用实际 `COL02` 预解析数据，给上述样本仅加 ID（如 `02 42 00`），28/28 报长度错误；再补末尾零（`02 42 00 00`），28/28 正确解析且反向编码一致。`HidP_SetUsages → HidP_GetUsages` 单值扫描：ID 2 的 Consumer `1…0x029C`（668 项）变化掩码为 `FF 03 00`；Button 页 `0x09` 的 1…10 均可往返，掩码 `00 00 0F`，末字节依次为 `01…0A`，是**索引而非位图**。掩码按去掉 ID 后的三字节列示，不是空口抓包，也不能据此断言未变化位的含义。

- **交叉检查**：14 个实测 Consumer 使用码分别搭配 Button 未按及 1…10，154/154 种组合在 Windows 本地缓冲区内往返正常，单独清除 Consumer 后仍保留原来的 Button 状态。这不是同时按下两个实体键的蓝牙实测。

## 补充：请同时核对服务表，不要把它与 Report 2 长度混为一谈

2026-12-23 全量比对实物 `2A4B` 与 7 条 `2908`，并以零数据访问权限复核 Windows 的 5 个 HID 集合。两侧都定义 7 组 ID/类型，其中 6 组对应。`COL02` 只有 Input 02，完整长度为含 ID 4 字节。另有以下差异：

- `2A4B` 最后一组 `FF80:0000` 同时声明 Input 05、Output 05，各 20 字节；Windows `COL05` 能在本地初始化这两种报告。实际引用中 `003C = 05 01`，未见 `05 02`。
- `2A4D` 声明 `003D` 下 `0040 = 06 01`，表示 Input 06；`2A4B` 和 Windows 的五个集合中均未找到 Input 06。请核对该特征的属性、用途、方向和量产 GATT 表，不要只根据缺项改编号。**不能据此断定它是普通键缺失的原因。**

## 请固件团队核对

1. 对照该批次量产源码与上述 `2A4B` 实测片段，检查按下、保持、松开各分支是否只传递了 Consumer 的 16 位值。请回传候选版本的 Map、报告引用和实际通知长度。Windows [InputReportByteLength](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/hidpi/ns-hidpi-_hidp_caps) 包含 ID，本报告使用直接读取的 Map 确认特征值长度。
2. 在保留此 Map 的前提下，按真实 Button 状态构造完整值。仅在普通键单独操作且 Button 为零时，↑ 的 GATT 对照值为 `42 00 00 → 00 00 00`，Windows 对应 `02 42 00 00 → 02 00 00 00`。不要在 GATT 值前再加 `02`，也不要把所有 Button 强制清零。
3. **验收**：同硬件、同系统对比原版与候选版。请回传脱敏的 Map、引用、实际通知值及 Windows 原生 `COL02` 完成报告。逐个短按四方向、OK、返回、Home、音量±、静音、YouTube、Netflix、电源、输入源，须按顺序收到 14 对可归属的正确按下和松开，无误触或卡键；重连后复测，并确认原有 Button 功能与 ATVV 语音正常。仅离线解析或通知计数增加不算通过。

## 公开依据及适用边界

- Bluetooth SIG [HIDS §2.5.3.2 表 2.7、§2.6](https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/hids_v1-0_1765320236/HIDS_v1.0/out/en/index-en.html#UUID-324b1d18-c868-a306-94b7-bf35b13e85ee)：引用给出 ID 和类型，Map 定义格式。[HOGP §4.8.1](https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/HOGP_v1.0/out/en/index-en.html#UUID-bf93c15b-87c3-a9dc-88e7-e4491e8d7700) 描述主机转换层在交给 USB HID 类驱动前添加 ID。
- 杰理公开 SDK 的[通用 GATT 表](https://github.com/Jieli-Tech/fw-AC63_BT_SDK/blob/fdc018de81629e21e594d677cf05f87d288be0f0/apps/hid/modules/bt/ble_hogp_profile.h#L138-L169)与上述句柄和引用吻合；[读取 Map](https://github.com/Jieli-Tech/fw-AC63_BT_SDK/blob/fdc018de81629e21e594d677cf05f87d288be0f0/apps/hid/modules/bt/ble_hogp.c#L767-L776)与[发送报告](https://github.com/Jieli-Tech/fw-AC63_BT_SDK/blob/fdc018de81629e21e594d677cf05f87d288be0f0/apps/hid/modules/bt/ble_hogp.c#L1660-L1691)分开实现：`ble_hid_data_send` 按 ID 选句柄，向下传递调用方的 `data, len`，该函数不按 Map 自动补齐。
- 杰理语音遥控示例的 [Consumer Map](https://github.com/Jieli-Tech/fw-AC63_BT_SDK/blob/fdc018de81629e21e594d677cf05f87d288be0f0/apps/hid/examples/voice_remote_control/app_remote_control.c#L108-L128) 是 **ID 1、1 bit × 16 的位图**，[按键与释放](https://github.com/Jieli-Tech/fw-AC63_BT_SDK/blob/fdc018de81629e21e594d677cf05f87d288be0f0/apps/hid/examples/voice_remote_control/app_remote_control.c#L345-L379)均传长度 2，与其自身定义相符。**未找到该批次量产源码**；相同句柄不能证明样机采用杰理芯片、这份 SDK 或该示例，更不能直接照搬其长度与键码。
