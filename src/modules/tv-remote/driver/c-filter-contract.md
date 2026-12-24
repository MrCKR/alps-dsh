# 方案 C：BthPort ETW 能否在记录敏感数据前只选一只遥控器？

**结论（Windows 10 19045）：本机已成功收过四方向的 C/402 路径未通过设备范围要求。** 现有实现改变系统级设置，之后才在接收端验证目标。实机 402 事件没有可直接比较的对端地址或连接号；该提供程序的清单没有声明自定义过滤器。不能通过把现有操作封装成 UAC 弹窗，就把影响缩到一支 011B。没有找到其他足以保证源头隔离的微软公开契约。这不是断言驱动内部绝无其他能力，也不是断言蓝牙耳机或键鼠一定会失效。

判断标准是：**开启敏感日志之前**就能指定已配对的那只实物；即使另一只同款设备接入，也不因本操作而让它的敏感内容进入诊断事件。只让插件输出目标按键是另一个、更窄的要求。文档复核与下述本机元数据检查均未开启、改动或附加跟踪会话，未读取任何事件内容或数据包。

## 本机实测：数据能否在交给插件之前按实物筛选？

2026-12-23，Windows 10 Pro 19045，BthPort 文件版本 `10.0.19041.3636`。只读检查 [c-scope.ps1](./c-scope.ps1)：确认 `Microsoft-Windows-BTH-BTHPORT` 的 GUID，读取事件清单，调用 [TdhEnumerateProviderFilters][enum] 得到 **返回码 0、过滤器 0 项、0 字节**。再用清单的真实事件描述符和虚构常量 `1` 调用 [TdhCreatePayloadFilter][create]，立即释放成功构造的对象，不聚合、不提交到会话。每行各含一个已声明整数字段作阳性对照（均为 0），不存在的字段作阴性对照（均为 87）。这里只检验条件能否构造，不是过滤生效或收到通知的测试。

| 事件 v0 | 含义 | BtAddress | bthAddr | Connection_Handle | 首个 Binary 列作整数比较 |
| --- | --- | ---: | ---: | ---: | --- |
| 247 | BRB_L2CA_ACL_TRANSFER | 0 | 87 | 87 | BufferStart: 87 |
| 263 | 写入 HCI 数据包 | 87 | 87 | 0 | Data: 87 |
| 264 | 读取 HCI 数据包 | 87 | 87 | 0 | Data: 87 |
| 267 | BRB_L2CA_SEND_FIXED_CHANNEL_DATA | 87 | 0 | 87 | DataStart: 87 |
| 302 | BRB_L2CA_CONNECT_FIXED_CHANNEL | 87 | 0 | 87 | 无二进制列 |
| 402 | 旧试验实际交付四方向的事件 | 87 | 87 | 87 | BIP_Data: 87 |

`0` 是构造成功，`87` 是参数无效，不能单靠错误码判断原因。结合本机清单逐列确认：402 仅有 `CommandPacketsAllowed`、`AclWriteCredits`、`BIP_Type`、`BIP_DataLen` 和 `BIP_Data`。即使前四个整数字段可筛，也不是设备标识；最后一列为二进制块，微软[明确不支持用载荷谓词匹配这种字段][predicate]。263/264 可构造临时连接号条件，但连接号不等于稳定配对身份；重连需重新建立归属。其结果也不证明可以取得默认策略已省略的值。

**为什么其他三个地址列不能直接替换 402？** 267 是发送请求，302 是连接请求，不能用它们证明收到普通键通知。247 对应的 [BRB 结构][acl]有对端地址，并可描述读或写；但它针对先前打开的 L2CAP 通道，微软[栈说明][stack]将 BLE ATT/GATT 交给 BthLEEnum 实现。没有证据证明此样机的入站 HOGP 通知会作为带完整键值的 247 事件出现。不能仅凭有 `BufferStart` 字段就推定有可用值。即使存在，按地址构造会话过滤条件也不是上游按地址开放敏感数据。

只读复核命令（开发者适用，不属于产品使用流程）：在仓库根运行 `pwsh -NoProfile -File src/modules/tv-remote/driver/c-scope.ps1`。测试中设置 `TVR_CHECK_MANIFEST=1` 才会核对这台系统的清单基线；不同版本返回新字段时应重新审查，不能据此自动启用诊断。参考 [回归用例](../driver.test.mjs)。

## 2026-12-23 14:38 地址限定的实物按键对照

此前只验证了 TDH 能构造地址条件。本次经用户选择，核对当前插件保存的 `remoteId`、已配对且在线的 011B、COL02、ATVV 父链及容器后，使用[独立验证器](./address-check.cpp)同时限定事件 ID 247/267 与各自声明的目标地址字段。没有请求 402 或 263/264，未改 BthPort 配置，未记录二进制载荷、声音或键鼠输入。只对同一设备发起非缓存电量读取作为连接对照，不读受限制的 HID GATT，不触发 DSH 操作。

第一次用户说明错过，排除。第二次 14:38:15.647–14:38:48.451，用户确认按过方向上。系统接受两个 ID 与地址条件，非缓存电量读取成功、返回 1 字节；目标在线。`transfer247=0 send267=0 candidateInbound=0 scopeFault=0 unknown=0 lost=0`，停止及处理返回值均为 0，临时跟踪会话、临时编译目录均为 0。同期正式插件日志未出现新报告，最后落盘时刻早于本次窗口，不能把该旧读数当作实时计数。

**本机判定：没有可接入的地址限定事件，不把验证器引入正式接收器。** 电量正常不证明这两种事件一定经过相同通道，也没有匹配事件可独立验证地址条件实际命中；不能进一步断言是驱动层丢弃、字段值差异还是该传输不使用这两个 BRB 事件。下一次验证需要新的输入来源证据，而非重复同一按键流程。

## 过滤发生在哪一步

| 环节 | 微软文档给出的能力 | 对方案 C 的含义 |
| --- | --- | --- |
| 提供程序（provider）准备事件 | 提供程序通常可在生成前检查级别、关键字；也可以自行解释约定的过滤数据。[EnableTraceEx2：Remarks][enable]、[Defining Filters][define] | 事件类别不等于蓝牙对端。若要承诺源头隔离，须有 **BthPort 自己**在开放敏感内容前按配对身份判断的依据。 |
| ETW 决定是否写入某个会话 | 微软说明，载荷和除级别、关键字外的属性过滤**通常**在提供程序已生成事件并交给 ETW 后执行；即使没有会话记录该事件，也可能已经生成。[EnableTraceEx2：Remarks][enable] | 在启用请求中一并提交过滤条件，不代表条件在敏感内容生成前执行。限制本会话也不能替其他会话设限。 |
| 消费者收到事件 | [EventRecordCallback][consumer] 的输入已是 `EVENT_RECORD`。 | [接收回调](./legacy-transport.mjs#L274-L309) 取出事件数据，再通过[随机探测标记与连接句柄](./legacy-transport.mjs#L133-L169)、[通知及用途白名单](./legacy-transport.mjs#L192-L259)筛选按键。这限制后续处理和输出，不能撤回上游已生成或已交付的内容。 |

## 三种过滤机制和一个查询接口

- **事件 ID。** [当前启用请求](./legacy-transport.mjs#L95-L110) 使用版本 2、单个 `0x80000200`（`EVENT_FILTER_TYPE_EVENT_ID`）描述符，包含 263、264、402；另有级别 4 和关键字掩码。[EVENT_FILTER_EVENT_ID][id] 只有包含/排除标志、保留位、数量和 ID 列表。相同 ID 的不同对端无法靠这个列表区分。[标准范围过滤][descriptor]中的 PID 是进程 ID，也不是设备产品号或蓝牙地址。
- **载荷（payload）。** [TdhCreatePayloadFilter][create] 针对清单提供程序的指定事件构造条件；[PAYLOAD_FILTER_PREDICATE][predicate] 按清单字段名和类型比较，支持整数和字符串等，明确不支持二进制块。不能把业务代码从帧内解析连接句柄的逻辑当作 TDH 可用的任意字节偏移谓词。即便某事件另有可比较的地址字段，也还需证明字段与目标配对身份的关系；会话匹配本身仍不保证生成前隔离。
- **提供程序自定义过滤（schematized）。** [EVENT_FILTER_TYPE_SCHEMATIZED][descriptor] 可把约定的数据交给提供程序的 [EnableCallback][callback]；[具体语义由提供程序定义][define]。是否向某会话写入事件，与是否在构造敏感载荷前就排除其他设备，是两个问题。通用接口没有为 BthPort 定义设备选择器、适用事件或执行时点。不能自行填入 MAC、设备路径或连接句柄就假定驱动会执行。
- **清单枚举。** [TdhEnumerateProviderFilters][enum] 读取 XML 清单中声明的过滤器，[PROVIDER_FILTER_INFO][info] 描述过滤器 ID、版本和数据属性。它不是查询当前启用策略或验证执行时点的接口。成功枚举出定义仍需核实语义；成功但结果为空只说明该清单未列出定义。缓冲区不足、找不到架构或资源文件也不能当作零项，更不能据此排除未公开实现。

## 动态更新和撤销的边界

**有依据的是变更会话。** 对已注册并已向本会话启用的提供程序，[EnableTraceEx2][enable] 可更新级别、关键字及过滤器；再次调用会替换本会话该提供程序的过滤集合。清空过滤器是取消过滤，不是停收。`DISABLE_PROVIDER` 是让该会话停收；[其他会话仍可能使提供程序保持启用][callback]。即便调用成功并等到回调结束，也不是驱动已重新读取或清除敏感日志策略的证明。

**缺少依据的是切换 BthPort 敏感日志策略。** 微软 [Bluetooth Virtual Sniffer][btvs] 说明 Full Packet Logging 会让通常丢弃的内容进入 HCI 日志，包括 HID 报告和加密密钥。该页的 `Address` 是分析器主机 IP；限时说明属于另一个按钮 Set or Extend Debug Mode。该页未承诺按蓝牙对端启用、在 19045 上免重载切换或到期自动恢复，也未把该按钮等同于下述注册表参数。

[检查脚本的准入条件](./check-c.ps1#L14-L39) 会检查其他连接和跟踪会话；这是环境检查，不是提供程序强制的设备边界。[试验分支](./check-c.ps1#L432-L477) 面向 `BthPort\Parameters` 下的 `EtwLogSensitiveData`、`MaxEtwBytes`、`EtwDropLargeEvents`，没有按配对实物指定作用域。脚本区分恢复注册表和[再次拔插适配器](./check-c.ps1#L490-L502)，且提示驱动可能缓存旧值。这只说明脚本的防护假设，既不证明必须拔插，也不证明删值或拔插就一定恢复运行态。

因此，不能把方案 C 标为“仅此设备、免重载、可即时撤销”。改变判断需要适用于目标版本的提供程序说明，明确设备身份绑定、非目标敏感内容在生成前的处理、并发会话与重新连接时的作用域，以及启用和撤销何时在驱动中生效。仅凭过滤器设置成功、回调只输出目标按键或配置值已还原，都不足以满足这些条件。

## 2026-12-23 原道耳机与遥控器的共存基线

本次用户选择只测耳机，未要求操作其他设备或按遥控器。Windows 10、同一个 Realtek 适配器、已配对的 011B 遥控器，系统诊断配置为默认。现场仍是 11:42 启动的旧接收器，**不是增强 C 试验，也不是 13:06 新版验收**。未重启、未改系统参数、未创建或附加蓝牙跟踪。通过 Windows 经典蓝牙连接标志确认原道耳机已连接，按 WinRT 的 BLE 与经典蓝牙端点计数复查；只对原道立体声播放端点读取聚合电平，不捕获音频内容，不查看键鼠输入。

| 时段（本地时间） | 实际观察 | 能证明什么 |
| --- | --- | --- |
| 13:37，持续 16.173 秒 | 用户正在播放音乐。播放端点 150/150 次为活动，150/150 次峰值超过 0.0001；15/15 次仍为默认媒体输出。窗口前后均为目标遥控器连接、另有 1 个蓝牙连接。 | 该段采样中系统向耳机输出了非静音音频。没有全程同步采样遥控器连接。 |
| 13:37:16–13:37:42 | 系统日志中按 BTH、Bluetooth、Audio、USBHUB 和 Kernel-PnP 提供程序名筛选的警告、错误或严重事件共 0 条。 | 仅限所查日志与级别，不排除未记录的瞬时断音、延迟或音质问题。 |
| 13:39，独立复核 7.454 秒 | 交错读取连接与播放端点，16/16 次目标遥控器在线、另有蓝牙连接且耳机为活动的默认媒体输出。此时非静音计数为 0/16。 | 支持短时同时在线；不能把第二段当作在音乐播放中连续采样，也不能由静音推断故障。 |

结论：确认了默认配置下同时在线和一段实际媒体输出。未取得“增强 C、完整实体键对和持续耳机播放”三者同窗证据，不能外推增强模式、蓝牙键鼠、ATVV 或长期稳定性。系统音频端点电平不等于耳机扬声器实际输出的声学测量。

## 首次插回能否替代第二次插回？

**第一次是加载，第二次是恢复，不能把省掉恢复步骤当成验证过的持久化。** 允许首次提示只改变用户操作成本。以下对照不重放增强实验，不改变系统配置。

1. 核对[当时试验的执行顺序](./check-c.ps1#L443-L501)：适配器离线时建立临时设置，第一次插回后先撤回本次设置并核验默认，再运行按键检查，结束时再插回一次。结合[已收到的四对按键](../README.md#研究记录隔离条件下的四方向对照)，可知当时**撤回配置值不等于立刻失去原来已加载的行为**。这一现象与当前驱动实例缓存配置相符，不能仅凭该现象确定确切缓存位置、有效期或加载方式。
2. 2026-12-23 本机复核：Windows 上次启动时间 12 月 22 日 12:25:20；目标适配器 `DEVPKEY_Device_LastArrivalDate` 为 12 月 23 日 09:43:53。系统日志在 09:43:22 和 09:43:54 有两条 BTHUSB 18，文字是关于本地适配器存储链接密钥的提示，并非驱动加载成功或日志配置生效事件。该时间段未取得直接的 Kernel-PnP 配置事件，不能把两条提示当作两次硬件重载的独立证明。10:13 的旧接收记录又只看到 50 条缺值通知、0 个有效 402 按下，不能据此推断中间发生过系统重启。
3. **若第一次后撤回设置**，新驱动实例没有本次设置可重新读取，不能承诺以后正常重启、重新枚举或换端口仍有效。**若一直保留设置**，现有方式仍是系统级诊断，不随选定设备或模块自动退出；也没有证据说明卸载后仅还原注册表就能立即撤销本次加载的行为。这两种情况都不是已经通过的一次性初始化。

### 新版在耳机在线时的实际对照（默认策略）

13:40:32 已出现内存启动的新接收进程；13:40:36 记录 Raw Input、COL02、DirectInput 均打开。13:44–13:49 复核适配器到达时间未变，BthPort 活跃跟踪会话为 0。用户确认按过方向上；操作前后 Windows 查询显示一个目标 BLE 遥控器和一副原道经典蓝牙耳机连接，未要求断开其他设备。没有新记入的 HID 报告、DirectInput 缓冲事件、拒收或方向命中。最近落盘计数仍是 13:40:37，**不是按键时刻的实时快照**；[当前逻辑](../host.js#L914-L933)不因只有空闲读取数变化就写盘。不能据此判定按键丢失位置、断音与否或增强 C 共存。与 13:37 的播放电平采样不是同一窗口。

## 点击授权、共存和退出的产品决定

| 边界 | 现有证据 | 决定 |
| --- | --- | --- |
| 首次授权 | Windows 可由用户确认管理员操作。但[原实验写的三个参数](./check-c.ps1#L443-L466)都在 BthPort 服务路径，不含配对设备选择器。 | 不能把“只处理所选遥控器”描述成“只影响所选遥控器”。不把该系统改动放在日常初始化中。 |
| 免重载启用 | [成功记录](../README.md#研究记录隔离条件下的四方向对照)发生在适配器重新加载后。这不是证明必须重载的对照实验。 | 未证明不重载也会生效，不能承诺只点击一次就立即可用。 |
| 外设与听写 | 成功记录来自隔离环境、DSH 退出状态。其他连接被[实验自身的门槛](./check-c.ps1#L379-L387)排除，30 分钟也是脚本限制。旧默认环境听写可用但普通键未通过。 | 不能推断必须关蓝牙外设，也不能宣称已共存。未做长时间音频、输入延迟、掉线、睡眠或跨重启验收。 |
| 关闭、故障与卸载 | 禁用自身会话只影响自身。微软[指出][enable]控制进程退出不必然解除提供程序。旧[临时守护](./check-c.ps1#L323-L377)按进程间消息跟踪改动，写注册表至告知守护之间有中断窗口；系统掉电、两个进程同时消失也不属于正常清理。 | 不能保证任意异常后立即撤销，更不能把删除注册表项等同于驱动运行态复原。不能强行停掉别人的会话。 |

**产品结论**：已验证的 C 版本不可直接集成。验证失败的是数据范围这一必要条件；不是因用户不允许点击，也不是已实测多设备互斥。只有找到先于全局数据开放的设备级机制，或找到默认条件就能交付独立按键的其他路径，才重新评估产品化。此调查没有改动正式接收器、系统配置或现场旧进程。

[enable]: https://learn.microsoft.com/en-us/windows/win32/api/evntrace/nf-evntrace-enabletraceex2
[define]: https://learn.microsoft.com/en-us/windows/win32/wes/defining-filters
[consumer]: https://learn.microsoft.com/en-us/windows/win32/api/evntrace/nc-evntrace-pevent_record_callback
[id]: https://learn.microsoft.com/en-us/windows/win32/api/evntprov/ns-evntprov-event_filter_event_id
[descriptor]: https://learn.microsoft.com/en-us/windows/win32/api/evntprov/ns-evntprov-event_filter_descriptor
[create]: https://learn.microsoft.com/en-us/windows/win32/api/tdh/nf-tdh-tdhcreatepayloadfilter
[predicate]: https://learn.microsoft.com/en-us/windows/win32/api/tdh/ns-tdh-payload_filter_predicate
[callback]: https://learn.microsoft.com/en-us/windows/win32/api/evntprov/nc-evntprov-penablecallback
[enum]: https://learn.microsoft.com/en-us/windows/win32/api/tdh/nf-tdh-tdhenumerateproviderfilters
[info]: https://learn.microsoft.com/en-us/windows/win32/api/tdh/ns-tdh-provider_filter_info
[btvs]: https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/testing-btp-tools-btvs
[acl]: https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/bthddi/ns-bthddi-_brb_l2ca_acl_transfer
[stack]: https://learn.microsoft.com/en-us/windows-hardware/drivers/bluetooth/bluetooth-driver-stack
