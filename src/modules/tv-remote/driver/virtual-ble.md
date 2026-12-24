# Windows 上的 011B 虚拟 BLE 对照实验

**开发测试，不是可用的 Windows 实机后端。** 当前保留 Windows 的唯一 Realtek 适配器和原生 ATVV，不切换驱动、不开启系统敏感日志、不常驻 WSL。这里验证的是独立 GATT 实现在拿到实际短通知时能否正确交给按键映射，而不是证明 Windows 已把实体按键转交给插件。

## 输入和证据

- 真实设备：本机只读查询 `180A/2A50` 得到 `02 D1 18 50 94 1B 01`，对应 VID `18D1`、PID `9450`、REV `011B`。同一支设备的 [214 字节 2A4B 与 7 个报告引用](011b-report-map.json) 来自此前 Linux 读数，14 个通知值见 [实测表](../README.md#g9n9n-0x011b-普通键实测2026-12-22)。
- 模拟部分：Windows Python 3.13.12，Bumble 0.0.236，[LocalLink](https://github.com/google/bumble/blob/main/bumble/link.py) 在单进程内连接两个虚拟控制器。测试用地址和配对状态只在内存里。未打开物理 USB、麦克风或键盘，没有发送聊天消息或审批操作。
- [接收原型](ble_report2.py) 只接受已有连接，检查连接对象、对端地址及类型、加密状态、PnP、完整 Map 摘要与唯一 `02 01` 引用。它不负责实际硬件配对；这些筛选条件不是安全身份认证的替代品。只订阅 Report 2 Input，不按枚举顺序或固定句柄猜测。
- [实验端](ble-lab.py) 刻意反向排列报告引用，值句柄与实机 `0x002B` 不同。使用 14 个真实两字节值，以及合成的完整三字节、重复按下、非目标报告、缺字节、附加 Button、断线等场景。两次 `no subscriber` 警告对应主动构造的非目标报告，不得产生按键。断线和异常都应取消而非提交当前动作。
- [Node 回归](../driver.test.mjs) 读取**实验进程输出**，传入已有 `resolveButtonId` 和 `createGestureTracker`，仅收集动作名称。未加密、错误地址、错误 PnP、截短 Map、重复 Report 2 输入引用均应拒绝。测试通过不代表真实蓝牙的配对、射频、长按时序、音频或 Windows 驱动链路通过。

## 开发复验

可选依赖只装在临时隔离环境中，正式包不引入 Python 依赖。若已有装好 [bumble 0.0.236](https://pypi.org/project/bumble/0.0.236/) 的独立解释器，可在仓库根目录执行：

```powershell
$env:TVR_BUMBLE_PYTHON = Read-Host 'Isolated python.exe path'
try { node --test src/modules/tv-remote/driver.test.mjs }
finally { Remove-Item Env:TVR_BUMBLE_PYTHON -ErrorAction SilentlyContinue }
```

未指定解释器时，整包测试跳过这一条，不联网安装。实验没有用于真实设备的 CLI，不要把模拟按键接到真实会话。

## 为什么不接管现有适配器

[Bumble 官方 Windows USB 说明](https://github.com/google/bumble/blob/main/docs/mkdocs/src/platforms/windows.md)要求控制器使用 WinUSB。本机日常适配器 `2B89:6275` 使用 `BTHUSB`，未发现第二只独立的蓝牙 USB 控制器。不能把这条路径当作可与当前 Windows 蓝牙连接共用的接收器。没有替换驱动或更改配对。

共享适配器上，独立程序按公开 [Windows GATT 描述符 API](https://learn.microsoft.com/en-us/windows/win32/api/bluetoothleapis/nf-bluetoothleapis-bluetoothgattgetdescriptorvalue) 查询 AE42、BFC5、ATVV RX/CTL 的配置均未成功，返回 `0x80070020`（共享冲突）。没有由此推断通道已关闭。正式版改由持有连接的辅助进程报告两个厂商通知通道的订阅结果，和收包、按键数分别统计；尚须使用新版本复核实际状态。
