# ShellDock · 实现细节与验证记录

[返回首页](../README.md) · [10.6 排障联动与实测](#diagnostic-links) · [10.5 网络连接](#network-connections) · [10.4 只读进程管理器](#process-manager) · [10.3 多网卡与系统信息](#monitor-interfaces) · [10.2 服务器监控仪表盘](#monitor-dashboard) · [10.1 监控采集与可靠性](#monitor-sampling) · [09.6 多目标发送与传输实测](#command-delivery) · [09.5 快捷命令与共享草稿](#command-workspace) · [09.4 外部编辑安全增强](#editor-safety) · [09.3 文件管理增强](#file-operations) · [09.2 终端与文件联动](#file-link) · [09.1 只读查看](#file-view) · [第八站交付对照](stage08-status.md) · [功能与实现](#已实现并验证的能力) · [外置编辑的覆盖边界](#外置编辑的覆盖边界) · [运行验证](#运行验证)

以下按交付批次保留原有开发记录。各批的测试数量对应当时的版本，不等于当前版本的桌面验收结果。

<a id="file-interactions"></a>

## 2026-12-31 · 文件拖放、上传队列与原地重命名

- **拖放落点**：[文件面板](../src/client/file-browser.js)统一分流远端路径拖动和本机文件拖入。空白处、普通文件行使用当前目录；目录行及其文件名、目录树、面包屑使用指定目录。本机事件在目标处停止冒泡，避免重复提交或误传父目录；兼容通过 `types`、`items` 或 `files` 提供文件的事件。
- **来源完整性**：[上传来源收集](../src/client/upload-source.js)在首次异步等待前保存条目和 FileList；混合文件/目录保持完整 roots 和相对路径。无法可靠匹配文件时整批报错，不静默上传一部分。
- **上传队列**：[共享队列](../src/client/transfer-queue.js)以 API 实例隔离，在宿主接受任务前展示读取、预检、待确认、暂存及提交状态。切换工具页继续执行，冲突可从传输页明确确认或取消。接受后替换成宿主任务，防止旧轮询响应抹掉新任务；上传下载共用列表。准备失败、取消或提交结果未知保留最近 20 条轻量记录，不保留 File 和回调，不对尚无宿主任务的记录提供重试。刷新浏览器不恢复未提交上传。
- **原地重命名**：[行内输入组件](../src/client/file-inline-rename.js)由慢速两次单击名称、单选 F2、文件列表或目录树右键进入。快速双击仍进入目录或只读查看。Enter/失焦保存，Esc 取消，文件默认选中主名；组合输入不触发提交。名称校验和远端错误留在输入旁，提交去重，导航/列表失效后不发送旧操作。多选 F2 保留批量预览流程。

验证：

- `npm run build:client`、`node test/browser/build.mjs`、`npm run check` 通过；`npm test` 共 **1,154 项：1,147 通过、0 失败、7 跳过**。新增 21 项覆盖改名手势及输入生命周期、队列接收竞态和本机终态、混合拖放来源。
- ego-browser 隔离工作台 + 临时 SQLite/内存凭据 + 真实 ssh2/SFTP 回环：3 次上传提交、1 次下载、2 次实际重命名；目录文件名上的 drop 写入子目录，普通文件行及空白区写入当前目录，缺少 Files 类型标记仍可识别。切页观察到上传从 checking 到 done，列表同时有 upload/download。
- 同名上传切页后从传输页取消，原目标保持 9 字节且提交计数不增加；不合法路径预检失败保留失败记录，无宿主重试按钮。下载到隔离目录后内容为 `root-drop`。右键和目录树均未打开改名弹窗，F2、Esc、同名校验和快速双击经过交互验证。
- 拖放以浏览器 DragEvent/DataTransfer 驱动；未替换已安装插件，未将隔离验证计入真实 DSH Desktop 验收。

### 同日补充：拖入上传间歇失败

- **原因**：窗口获得焦点时，超过 5 秒的目录快照会后台重验。原上传入口共用条目操作的 `canAct`，刷新中直接拒收、刷新后因快照对象变化取消已接受的上传；上一笔仍在预检、传输或刷新时，后续 drop 也会静默返回。
- **目标固定**：[上传目标绑定](../src/client/upload-target.js)使用已经完整确认的目录，独立于列表对象身份。焦点刷新、同目录刷新可继续接收；首次加载、部分流式列表和新导航的缓存预览不接受。收到后固定会话和绝对目标，换目录或切页不改写目标；断连、控制器销毁则取消尚未提交的任务。删除、改名和远端移动仍保留原严格条目校验。上传后的定位刷新保留可命中的同目录行，避免子目录落点退化成父目录。
- **连续批次**：[入口队列](../src/client/upload-inbox.js)按文件面板控制器共享，包含正在处理的一笔最多 16 批。每次同步保存拖放来源，串行执行预检、冲突决策和上传；冲突决策返回不代表解锁。等待项展示文件名、大小和目标，可独立取消；本机准备项不调用宿主取消接口。释放绑定任务身份，旧错误回调或旧确认不能清除下一批。不能接收的情况显示具体原因，菜单和对话框上的拖放不会落入背后的目录。
- **回归**：新增 26 项，覆盖同步捕获、容量、连续拖入、跨组件共享、刷新/导航、冲突和取消、断连/销毁、旧通知异常及本机取消按钮。最终构建、浏览器夹具构建、`npm run check`、`npm test` 通过：**1,180 项，1,173 通过、0 失败、7 跳过**。
- **浏览器证据**：ego-browser 通过 CDP `Input.dispatchDragEvent` 携带真实本机文件路径并按实际坐标命中，以延迟 900 ms 的目录接口和真实 ssh2/SFTP 内存回环放大竞争。焦点刷新中连续 3 批全部进入指定子目录；上传完成刷新中追加批次仍命中子目录。总共 6 次提交、6 个文件写入正确路径；取消等待项和首批同名冲突后，其余批次继续，被取消文件未写入。未手动操作 Windows 资源管理器，也未替换已安装插件，不计入真实 Desktop 验收。

<a id="diagnostic-links"></a>

## 2026-12-30 · Stage 10.6 · 故障排查联动与性能验收

[第十站六批计划](roadmap.md#stage10-plan)的最后一批。复用当前 SSH 登录、监控与只读列表。以下是隔离环境的结果，不替代真实 DSH Desktop 验收。

### 从指标找到进程和连接

- [监控详情](../src/client/monitor-dashboard.js)可按 CPU 或 RSS 降序打开进程页，按下载或上传速度降序打开网络页。后者是全会话连接排行，不按监控选定的网卡过滤，不把网卡合计当成进程流量。无吞吐读数的行排在后面。
- 内存前五中可核对身份的行可直接定位进程。进程和网络页选中一行后，可互相定位。**PID 与启动 tick 必须同时相同**，不按名称、端口或 PID 子串查找。网络页匹配监听或外连汇总行的归属，不枚举每个接收连接的工作进程。
- [监控采集](../src/host/monitor-extra.js)用 `ps` 选候选，在读取 RSS 前后比对 `/proc/<pid>/stat` 的进程名与启动时间。[网络采集](../src/host/network-sockets.js)在原有 `ss` 或 `/proc` 命令中按 PID 缓存启动 tick，名称一致才附带。两者都未新开采样通道；旧帧仍可读。分次读取不是系统级原子快照。
- [定位请求](../src/client/diagnostic-link.js)只传排序列和可选身份，绑定当前会话与目标工具，重置旧筛选、滚动和页码。缺少启动时间时不提供精确跳转；退出、复用、权限不足或截断时可出现「未匹配」，不自动选中同 PID 新进程。输入筛选或点 **清除定位** 可解除限制。失效快照不提供定位。

### 手动选取诊断摘要

在监控详情或进程、网络选中行点 **选取诊断摘要**。[摘要](../src/client/diagnostic-summary.js)打开时冻结数值，所有复选框默认不选。监控仅列出未隐藏的分区，网络速率取当时选定网卡的合计。预览列出采样时间、来源、缺失项和受限或截断提示，采样失败或断开后注明旧快照。

复制内容与预览相同。允许保留 PID、端口、字节数、协议和连接状态计数等诊断信息；不带主机标识、IP、名称、账号、完整命令、路径、环境变量或凭据。复制失败可手动选中预览。打开摘要不触发额外采样，不落库，不发给 AI。

### 十会话短时实测

复现：`npm run --silent bench:monitor`。见[运行脚本](../scripts/bench-stage106.mjs)、[回环夹具](../scripts/stage106-fixture.mjs)、[本次原始数据](evidence/stage106-monitor.json)。Windows x64、i5-13400、Node v24.22.3，基于 `c92c640` 加本批未提交源码。真实加密 SSH 回环，10 次登录，13 个接受 PTY 请求的 shell 通道，其中同一登录的 4 路持续输出。两阶段均维持输出；第一阶段只关闭采样，第二阶段对 10 个会话并发发起同类请求，依次轮换监控、进程、网络，轮间隔 20 ms。

| 预热后，每阶段 120 个探针 | 不采样 | 加速采样 |
| --- | ---: | ---: |
| SSH 写入调用 P95 | 0.251 ms | 0.274 ms |
| 写入至回环回显 P95 | 0.477 ms | 1.191 ms |
| `setImmediate` 调度 P95 | 0.164 ms | 3.470 ms |
| CPU（单核口径） | 1.681% | 9.730% |
| RSS 采样峰值 | 75.65 MiB | 97.04 MiB |
| 活动通道峰值 / 阶段结束 | 13 / 13 | 23 / 13 |

监控、进程、网络分别完成 360、350、350 次请求，探针与请求均无失败、无超时。验证监控请求合并、进程与网络同类互斥、取消后恢复、断开和销毁时取消在途读取。含预热和取消测试，1,112 个通道全部关闭，最终活动连接、通道、夹具计时器及双端套接字均为零。

**范围**：经正式 API 处理器和 SSH 通道，HTTP 请求对象、远端 Linux 帧与输出为模拟数据，无远端系统 PTY。CPU 和 RSS 包含同进程的夹具服务端。加速负载并非界面实际刷新周期，写入调用不代表按键到显示的时间。真实主机采样成本、桌面输入和切换、系统句柄、8 小时长稳仍须按[发布门槛](release-gates.md)验证。

### 验证

- 隔离浏览器 + 临时库 + SSH 回环：按 CPU 和下载速度降序，内存前五 → PID 42 → TCP 443 监听行 → PID 42，模拟同名同 PID 启动时间变化后显示 0 行。三类摘要的内存剪贴板与预览一致，未写入系统剪贴板；监控失败时仍标明上次有效时间和非实时状态。未向终端输入命令或触发进程详情读取。
- `SHELLDOCK_LINUX_MONITOR_TEST=1 node --test test/monitor.test.js test/monitor-view.test.js test/stage03-exec.test.js test/stage101-*.test.js test/stage102-*.test.js test/stage103-*.test.js test/stage104-*.test.js test/stage105-*.test.js test/stage106-*.test.js` **206/206**。真实 Linux 普通用户 SSH 分别验证 `ss`、`/proc` 的 TCP 与 UDP 启动时间和进程列表一致。
- 客户端双构建 SHA-256 相同（`82ca1d56…`），`node test/browser/build.mjs` 通过。首次 `npm run check` 超出 Windows 命令长度上限，改按源码、测试和脚本分组，保留原有 182 条检查并新增 8 条；重测通过。`npm test` 共 **1,133 项，1,126 通过、0 失败、7 跳过**（Windows POSIX 执行位、可选 Linux 工作目录和五项 Linux 监控；五项监控在上述专项已运行）。

<a id="network-connections"></a>

## 2026-12-30 · Stage 10.5 · 只读网络连接

对应 [NET-01 至 NET-03](requirements/acceptance.md#net-01) 的会话内只读范围。网络页回答「这个远程地址连到了哪个端口、由哪个进程处理、服务器实际收发了多少」。它不使用整张网卡的速率估算单连接，也不探测对端。

### 读数与归属

- [采集器](../src/host/network-sockets.js) 仅在允许 exec 的现有 SSH 连接上读取 Linux 本机套接字。`GET /network?sessionId=…` 每次最多一个采集通道，同一客户端并发读取返回 `NETWORK_BUSY`。10 秒超时，输出上限 6 MiB，最多 12,000 个套接字；超过行数提示截断，帧不完整则拒绝。中断请求或断开连接会取消采集，不影响交互终端。
- 优先 `ss -tunapiHe`，远端 awk 只返回端点、协议、状态、所有者、套接字标识和计数。没有可用的 `ss` 时读取 `/proc/net/{tcp,tcp6,udp,udp6}`，尽可能按 inode 匹配 `/proc/<pid>/fd` 和 `comm`。不回传文件描述符目标路径或 cgroup，不安装依赖、不提权。权限不足时仍保留可见地址；缺少 PID 的未归属连接按协议汇总为未知。
- [归属](../src/host/network-aggregate.js)：共享同一套接字时取可见最小 PID。TCP 连入按本地端口、地址和作用域优先匹配明确监听，其次匹配通配监听；由 worker 接手的连接仍计入监听行。同端点多个独立监听无法唯一判定时不猜 PID。其余有主进程的外连按进程与协议汇总；`TIME_WAIT` 不计入。UDP 展示监听或已知对端，不填 TCP 连接数、速度、总量。
- **上传 = 服务器发出并获确认**（`bytes_acked`），**下载 = 服务器收到**（`bytes_received`）。对同时可识别的 TCP 连接逐条用整数计数相减，除以实际采样间隔，再汇总为 B/s。累计值是当前所列连接的计数之和，连接结束后可减少，并非永久账本。缺计数的方向不补零，无法可靠识别套接字时不推算速度。
- 新连接及计数回退时从 0 开始。基线只留在当前 SSH 客户端内存；手动刷新、恢复可见、重连、失败重试或相隔超过 30 秒重新起算。`/proc` 回退没有字节和速度，统一显示 `—`。

### 列表与详情

[网络页](../src/client/network-view.js) 可见时约每 2 秒采样，不重叠。按名称、PID、协议、监听端点或对端筛选，11 列可排序，缺项靠后。双击、Enter 或右键「查看连接」打开[独立详情标签](../src/client/network-details.js)。详情复用同一帧，按身份跟随当前行，支持复制远程 IP 或带端口地址。每页 100 条，每组最多展示前 5,000 条详情，超出的对端仍参与汇总和检索。刷新失败或断线明确标为旧快照，重连不沿用旧标签。NET-04 归属地和 NET-05 路由追踪仍暂缓，不向外部服务发送地址。

### 独立验证（不计入真实桌面签收）

- `SHELLDOCK_LINUX_MONITOR_TEST=1 node --test test/monitor.test.js test/monitor-view.test.js test/stage03-exec.test.js test/stage101-*.test.js test/stage102-*.test.js test/stage103-*.test.js test/stage104-*.test.js test/stage105-*.test.js`：183/183。覆盖多进程共享、双栈与作用域、监听歧义、PID 与 socket 变化、截断、无权限、回退和取消。
- [真实 Linux OpenSSH](../test/stage101-linux.test.js)：同一普通用户登录中保留 PTY，另由隔离回环测试程序持有 TCP 两端和 UDP 端口。服务器发出 2,097,152 字节、收到 1,048,576 字节；对应方向差值精确相等，另一方向不变。强制回退后仍识别监听与 UDP 所属进程且无吞吐。测试通道关闭后仅保留 PTY。另在无外网、只读 Alpine 3.22 容器核对 BusyBox 回退能匹配回环监听 PID。
- 隔离浏览器与 SSH2 合成帧：按对端筛出监听、排序、键盘和右键开标签、IPv6 复制菜单、单独关闭标签。5,002 条连接计入汇总，详情提示上限 5,000、共 50 页。坏帧保留旧快照，监听消失显示找不到目标。切到文件页时采样次数保持 69，返回即到 70；断开后停在 106，重连后第 107 帧速率归零，无旧标签。
- `npm run build:client` 两次 SHA-256 相同（`223b768b…`）；`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 共 1,110 项，1,103 通过、0 失败、7 跳过（Windows POSIX 执行位、可选 Linux 工作目录和五项 Linux 监控；五项监控已在专项中运行）。多会话开销与真实桌面仍待验。

<a id="process-manager"></a>

## 2026-12-30 · Stage 10.4 · 只读进程管理器

覆盖 [PROC-01、02、03、05](requirements/acceptance.md#proc-01) 的只读范围。页面不发送信号，不写终端，不安装工具，不提升权限。PROC-04 另行评估。

### 从表格定位到单个进程

- 从监控详情或工具栏进入 **进程**。在名称、用户、命令行中做不区分大小写的子串筛选。七列表头均可切换升降序，默认 CPU 降序，空值在末尾，同值按 PID 排序。每页 100 行，匹配数指本次样本中所有匹配项。
- [列表与选择模型](../src/client/process-model.js)用 PID 和 `/proc/<pid>/stat` 第 22 字段（启动时钟滴答）识别同一进程。重排时选择随行移动，跨页也跟随；退出或 PID 复用时取消选择。缺启动时间的行不能打开详情。
- 双击、Enter 或右键打开[详情](../src/client/process-details.js)。按进程分标签，可拖动或用方向键调节上下、左右分隔条。首次打开和点「重新读取」才读详情；表格刷新和标签切换不重读。切出进程工具卸载详情，断线清掉详情内容。
- **复制前复核**：详情中的「复制全部」只含展示字段。右键环境项可复制值、单行或所有已显示的环境项。语言、时区、路径、终端等字段按白名单在远端过滤，宿主与界面再次筛选；不提供完整环境导出。疑似含凭据的命令整行遮盖，识别不保证穷尽，普通路径、参数仍可能含有内部信息。

### 数据口径及失败状态

1. [只读接口](../src/host/api-remote.js)只使用允许 exec 的当前 SSH 会话。`GET /processes` 与 `GET /processes/detail` 每次各用一个有界 exec。客户端切页、隐藏、断开会中止列表；宿主在断开或 HTTP 请求中断时清理通道。列表同连接互斥，采样约每 2 秒一次，另可手动刷新。宿主超时 10 秒，界面请求设 15 秒保护。
2. [列表采集](../src/host/process-list.js)用 Linux `/proc`、`ps`、`ls`、`awk`，排除采样脚本和它启动的辅助程序。RSS 由 KiB 转字节。CPU 以一个逻辑核为 100%，相邻两次的用户态、内核态时间增量除以 `CLK_TCK` 和系统运行时间差；多线程可超过 100%。缺 `getconf` 时暂按常见的 100 Hz。首帧、身份变化、计数回退、采样失败或间隔超过 15 秒后取 `ps` 生命周期均值；BusyBox 无均值时按 0 显示。缺工具、权限时只显示可读字段。
3. 一次最多检查 2,048 个候选 PID，采样响应上限 4 MiB，命令摘要最多 1,024 字节。截断样本显式提示，不用缺行推断详情里的进程已经退出。读失败、超时或断线保留最后一份列表并标为「旧快照」，断线可原位重连；不同会话不继承选择和详情。
4. [详情采集](../src/host/process-detail.js)在读取前后核对启动时间，按 NUL 字段解析。命令和环境各限 64 KiB，环境单值上限 2,048 字节，总响应限 128 KiB。无权字段单独提示；服务错误不附带远端原始输出。无环境轮询、日志记录或磁盘缓存。

### 验证

- `SHELLDOCK_LINUX_MONITOR_TEST=1 node --test test/monitor.test.js test/monitor-view.test.js test/stage03-exec.test.js test/stage101-*.test.js test/stage102-*.test.js test/stage103-*.test.js test/stage104-*.test.js`：152/152。新增测试覆盖筛选与分页、CPU > 100%、迟到结果、取消、权限、环境过滤和 PID 复用。首次模拟路由用例在通道创建前投递数据，改为等待异步派发后重跑通过。
- [真实 Linux OpenSSH](../test/stage101-linux.test.js)：一次普通用户登录，在隔离 PTY 启动带空格参数的测试进程，先后读取列表两次和该进程详情一次，模拟错误启动时间再读一次得到 `PROCESS_GONE`。四次 exec 结束后终端仍可用。另在无网络 Alpine 3.22 容器核对 BusyBox 首帧及可执行路径、详情帧。
- 隔离浏览器 + SSH2 合成帧：150% 样本、大小写筛选、按 RSS 重排、双标签对照、仅手动重读、同 PID 替换、错误旧快照、非 Linux、断开与重连。切到文件页后列表计数保持 45，返回立即到 46，详情仍为 3。重连后列表重新采样，无选中行、无旧详情。
- 两次 `npm run build:client` 产物 SHA-256 一致（`9450d162…`），`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 共 1,079 项，1,073 通过、0 失败、6 跳过（Windows 的 POSIX 执行位、一项 Linux 工作目录、四项 Linux 监控；后四项另在专项中通过）。真实桌面和多会话开销待验，不回填原始验收。

<a id="monitor-interfaces"></a>

## 2026-12-30 · Stage 10.3 · 多网卡与系统信息

对应 [MON-03](requirements/acceptance.md#mon-03) 和 [MON-04](requirements/acceptance.md#mon-04)，见[第十站计划](roadmap.md#stage10-plan)。独立验证通过，真实 DSH Desktop 待验。

### 切换网卡时，底栏和曲线如何算

- [网卡明细](../src/host/monitor-interfaces.js)复用每次采样的 `/proc/net/dev`，不增加 SSH 通道。按名称比较两次收发字节计数，首次、重新出现、计数倒退或基线失效时速率为 `null`。同名重复不计；最多返回 256 张，解析限 4,096 行、256 KiB，单行 512 字节。截断时提示列表不完整。保留旧 `network` 非回环合计字段供兼容，当前界面使用 `interfaces`。
- 点网络图右上角的名称，[自动模式](../src/client/monitor-network.js)选择本次可见、开机累计收发字节之和最大的非 `lo` 接口，不按瞬时速度排名。可以手动勾选 `lo`、VPN、`veth*` 等，最多 32 张。底栏、读数和趋势按相同集合求和。虚拟接口可能重复计算同一批流量，合计不代表公网吞吐。
- [会话历史](../src/client/monitor-series.js)每个时间点保留各卡速率，不论是否勾选或显示。切换后用**当前在场的有效集合**重算整段 120 秒；某一时刻缺任一成员的读数，就在该方向留空，不以部分和替代。当前缺失的勾选项标「不存在」并跳过；全缺时临时显示「自动」，没有非回环网卡则显示 `—`。网卡重新出现后恢复原选择，等待第二次可比采样。
- `POST /hosts/monitor-interfaces` 只接收 `{id, baseRevision, interfaces}`，按主机记录修订号更新 `options.monitorInterfaces` 并通知目录刷新。旧记录未设置或用户主动清空 `[]` 表示自动；改地址保留，同地址不同记录独立，随主机配置保存。过期修订或已删除记录拒绝写入。不把曲线、读数或本机八分区开关写入主机配置。

### 系统信息按需读取

点 IP 下方的 **系统信息**，或失败后点 **重试**。`GET /monitor/system?sessionId=…` 检查当前会话及 exec 权限，复用登录，单开一次[只读命令](../src/host/monitor-system.js)，不向终端写入。超时 10 秒，输出上限 64 KiB。关闭、断开和释放服务会中止在途请求；收不到响应时界面也有 15 秒截止时间。切换会话不会把先前结果填入新弹窗。

静态 POSIX sh 脚本读取主机名、系统、内核、架构、CPU 型号与逻辑核数、总内存、运行时间、IP 地址和根分区用量。只把 `/etc/os-release` 当数据读，不执行其中内容；`/proc` 提供 CPU、内存和运行时间。缺字段标「未知」，整帧不可用则明确失败。过滤控制字符，[展示和复制](../src/client/monitor-system.js)共用十行白名单，不附加命令、凭据或进程信息。主机名与 IP 仍会复制，分享前请自行检查。

### 验证

```sh
SHELLDOCK_LINUX_MONITOR_TEST=1 node --test test/monitor.test.js test/monitor-view.test.js test/stage03-exec.test.js test/stage101-*.test.js test/stage102-*.test.js test/stage103-*.test.js
```

- 监控专项 **119/119**，含真实 Linux OpenSSH。普通用户同一登录分别读取完整环境和模拟缺少 `hostname`、`ip`、`nproc`、`lscpu` 的环境，共两次 exec。后者仍能读取主机名、系统和核数，IP 未知，终端正常。真实回环卡首次无速率，第二次收发可测。
- 临时 SQLite + ssh2 合成指标 + 隔离浏览器：`lo` 流量最大时默认选 `eth0`。第 41 帧勾选 `eth0 + wg0`，立即出现 40 个合计速率点。移除 `wg0` 同时加入 `tun1`，再移除 `eth0`，自动回退 `veth9`；两项选择仍保留，恢复后先显示 `—`。主动点自动才清空选择。
- 系统信息首次打开、异常输出重开、手动重试共 3 次 exec，复制不触发读取，隔离剪贴板替身收到十行纯文本。交互终端未收到输入。不代表真实桌面剪贴板或长稳签收。
- `npm run build:client` 两次 SHA-256 一致，`node test/browser/build.mjs` 和 `npm run check` 通过。全量回归修复了离线注册依赖及采样监听兼容问题。其后旧 SSH 测试夹具生成的临时密钥曾解析失败，单跑 4/4 通过，再跑 `npm test` 共 1,046 项，1,041 通过、0 失败、5 跳过（Windows POSIX 执行位、09.2 可选 SSH、上述已启用的 3 项 Linux SSH）。

<a id="monitor-dashboard"></a>

## 2026-12-30 · Stage 10.2 · 服务器监控仪表盘

对应 [MON-02](requirements/acceptance.md#mon-02)，见[第十站六批计划](roadmap.md#stage10-plan)。独立验证通过，真实 DSH Desktop 待验。

### 如何使用

1. 点底栏监控摘要。展开后可看运行时间和负载、CPU、内存、交换空间、进程、网络、采样延迟和磁盘。默认全开；CPU、内存和网络的开关也控制底栏摘要。宽时两列，内容宽度不超过 510 px 改为单列。受高度限制时在详情内滚动。沿用 [WS-03 响应式工作台](stage06-status.md)，不恢复旧的左右换栏。
2. 右键监控区或点 **显示分区**。键盘聚焦底栏后按 `Shift+F10` 或菜单键，用 `Tab` 和空格切换原生复选框。`Esc` 先收起选择区并返回显示按钮，再按一次回到底栏。未连接也可设置；全隐藏仍有主机与 IP 行、系统信息、恢复提示及工具入口。
3. [仪表盘](../src/client/monitor-dashboard.js)复用已有采样；磁盘读写来自整盘汇总，容量为根分区；延迟是包含远端执行的采样耗时，不是 ping。10.2 版本网络取非回环接口合计，系统信息只展开已有读数；自 [10.3](#monitor-interfaces) 起改为按所选网卡统计，系统信息按需另读。

### 采样与配置的边界

- [底栏](../src/client/monitor-view.js)持有当前会话的轮询。隐藏分区或收起详情均不停止，工作台不可见或切到其他会话才暂停原会话。断线或出错时，旧数据标出采样时间和「非实时」。切回同一会话可看原历史；换连接从新基线开始。
- [曲线](../src/client/monitor-series.js)仅在对应标签内存中，横轴为最后一个有效样本之前的 120 秒，最多 120 点。百分比固定 0–100%，双速率同图共用纵轴，实线为收或读、虚线为发或写。缺项只断对应曲线，真实零值保留；暂停、失败、重启或间隔超过 1.75 倍周期时断线。时钟倒退清空旧时间轴。历史不存主机名、进程名或命令。
- [本机偏好](../src/host/monitor-preferences.js)独立保存在 SQLite `meta.monitor_preferences`，全主机共用，不参与远程同步。`GET /monitor/preferences` 读取；`POST` 仅接收一个 `{section, visible}`，事务内读最新值并合并、回读核验。不改 schema 或通用设置。缺失或损坏默认全开，下次合法保存修复。
- [客户端](../src/client/monitor-visibility.js)先更新显示，串行保存并合并同项连续变化。失败时退回最后确认的状态，可重新读取。窗口重新获得焦点或收到同源更新通知后重读本机数据，通知不携带指标。

### 验证

```sh
SHELLDOCK_LINUX_MONITOR_TEST=1 node --test test/monitor.test.js test/monitor-view.test.js test/stage03-exec.test.js test/stage101-*.test.js test/stage102-*.test.js
```

- **87/87**，其中新增 25 项：[SQLite 与 API](../test/stage102-preferences.test.js)、[数值和断点](../test/stage102-series.test.js)、[分区与保存队列](../test/stage102-dashboard.test.js)、[隐藏期间持续采样及会话隔离](../test/stage101-view.test.js)。真实 Linux OpenSSH 普通用户回环一次登录，6 个 exec 已结束，峰值 1；阻塞约 10.003 秒超时，之后采样恢复。
- 隔离浏览器 + 临时 SQLite + ssh2 合成指标：键盘连续隐藏八项，刷新后仍全隐藏，主机 IP 和系统信息可用。第 15 次采样时恢复网络，立即显示 14 个收速率点（第 1 次只建立基线）。模拟整次失败，恢复后的折线分为两段；部分指标失败保留其他读数。宽窗两列，660 / 430 px 浏览器视口下弹层分别为 410 / 180 px，八区单列无横向溢出。跳转进程工具可用，交互终端未写入字符。
- `npm run build:client` 两次 SHA-256 一致，`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 共 1,014 项，1,010 通过、0 失败、4 跳过（Windows POSIX 执行位、09.2 可选 SSH、10.1 两项可选 SSH；后两项已在上述专项启用）。未改安装版，不推定多会话长稳结果。

<a id="monitor-sampling"></a>

## 2026-12-30 · Stage 10.1 · 监控采集与可靠性增强

对应 [MON-01](requirements/acceptance.md#mon-01)，见[第十站分批计划](roadmap.md#stage10-plan)。已完成独立验证，未签收真实 DSH Desktop。

### 采样范围

- [采样服务](../src/host/monitor.js)通过已有 SSH 连接执行一次只读脚本。每次新开短命 exec 通道并关闭，不复用已经结束的通道、不借用交互终端，不额外登录、安装或提权。主机的 exec 关闭时不执行，明确非 Linux 时提示并停止轮询。
- CPU 为全机平均忙碌比例，逻辑核数另列。`/proc/stat` 前八列求和，idle 和 iowait 计为空闲，guest 不重复计入；首次用脚本内两次读数（默认间隔 80 ms），之后优先对比上次末值与本次首值。`/proc/loadavg` 为 1、5、15 分钟负载，不是百分比。
- 内存取 `MemTotal − MemAvailable`，后者缺失时仅在 MemFree、Buffers、Cached 全部可读时用三者之和估算。Swap 单列；总量为零表示未配置。`/proc/net/dev` 的兼容字段 `network` 为非 lo 接口合计字节差分，可能包含虚拟接口，不等同公网流量。
- [磁盘与进程采集](../src/host/monitor-extra.js)：容量取 `df -Pk /`，使用率按 df 报告，保留块会影响百分比。读写速率汇总 `/sys/block` 可见底层整盘，以 512 字节扇区计，排除分区、叠加设备、loop、ram、zram 及 NVMe 多路径成员，包含非根盘。最多遍历 1,024 项、纳入 256 块盘。远端用 ps 和 awk 取可见进程 RSS 前五，只回传 PID、进程名和 RSS，不取参数。
- 时间为本地宿主收到采样的时间；耗时含通道建立、脚本和传输，**不是 ping**。速率以两次采样完成的时间差估算；首样、计数倒退、接口或设备变化、时间倒退、间隔超过 30 秒、检测到重启和整次失败后重新建立基线。

### 故障与恢复

- [通道](../src/host/monitor-exec.js)从请求打开起限时 10 秒，stdout 上限 1 MiB，丢弃 stderr，不展示底层异常原文。同会话合并并发采样；取消和超时关闭当前或迟到通道。只有打开失败且释放了空闲目录通道时才重试一次，执行后出错不重放。
- [底栏](../src/client/monitor-view.js)只轮询当前会话。设置为 1 / 2 / 5 秒，默认 2 秒，等待本次完成再调度。隐藏窗口页面或底栏离开可见区域暂停新请求，恢复可见时刷新；收起详情不影响底栏。断线停止，标签切换和重连隔离结果。
- 缺项返回 `null`，显示 `—`，不画零点；局部失败仍更新可读项。输出不完整、超限、超时或非零退出等整次失败时不返回假指标，底栏不再报实时数字。上次有效快照只在对应标签内存里，详情显示时间与「非实时」；恢复后断开旧趋势，不跨故障插值。

### 验证与边界

```sh
SHELLDOCK_LINUX_MONITOR_TEST=1 node --test test/monitor.test.js test/monitor-view.test.js test/stage03-exec.test.js test/stage101-*.test.js
```

- [真实 Linux 回环](../test/stage101-linux.test.js)需预装 OpenSSH、Python 3、有 UID 1000 的普通用户及可启动隔离 sshd 的环境。本轮使用 WSL Ubuntu，临时密钥、固定主机指纹、仅回环监听。临时服务由 root 启动，实际 SSH 登录和采集是普通用户。
- 上述专项 **62/62**，含[通道](../test/stage101-exec.test.js)、[设备与 RSS](../test/stage101-extra.test.js)、[统计](../test/stage101-monitor.test.js)、[可见性和快照](../test/stage101-view.test.js)及已有回归。主场景仅登录一次，1 条 PTY + 6 次 exec，峰值 1 次采样；12 秒阻塞在 10,016 ms 超时，期间 PTY 可用，非零退出及超时后均能恢复。服务端关闭日志稍晚到达，限时等待核实 6 次关闭，仅 PTY 留存。
- 隔离浏览器 + ssh2 合成读数：CPU 25%、内存 75%，首次网速 `—`，下一次显示收发速率；缺内存和 ps 时其他指标继续，整次失败可看带时间的旧快照。断开时计数停在 35，同标签重连第 36 次不沿用原速率。
- `npm run build:client` 连续两次 SHA-256 一致，`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 共 989 项，985 通过、0 失败、4 跳过（Windows 的 POSIX 执行位、09.2 可选 Linux SSH、10.1 两项可选 Linux 回环；后两项已在专项启用）。桌面和多会话长稳开销未验。

<a id="command-delivery"></a>

## 2026-12-30 · Stage 09.6 · 多目标发送与传输实测

**范围。** 按[第九站修订口径](roadmap.md#stage09-plan)完成 CMD-03/04、FILE-15/19 的实现与隔离验证。复用传输队列，不新增第二个下载弹框。验证覆盖真实 SSH2 回环和模拟受限链路，不是公网、真实桌面或原始 AC 签收。

### 命令从哪里发、发到哪里

- [命令页](../src/client/command-actions.js)的卡片和共享草稿共用本页的「当前 / 全部 / 选择会话」。默认当前焦点分屏；全部仅含本窗口允许使用命令功能且已有就绪 PTY 的 SSH 会话。没有打开过 Shell 的后台连接须先打开终端。禁用 exec 的连接和临时直连不借此绕过限制，不包含本地终端。仅填入仍只操作当前命令栏。
- 每个目标列出主机、账号、端点、会话短标识、环境和分屏。勾选按标签维护，关闭最后一个所选标签退回当前；重连只沿用选择，不沿用授权。普通单行可复用本页同组确认；草稿、多行、展开模板、卡片的单次「全部会话…」仍逐次确认，生产目标额外勾选。目标变化不会静默改成子集发送。
- [客户端](../src/client/command-targets.js)先占用目标的[键盘写队列](../src/client/terminal-view.js)，等待前序输入后复核当前焦点、成员、主机、环境、敏感状态和终端身份；迟到的登录命令不能接到手动输入后。[宿主](../src/host/command-send.js)的 `POST /commands/send` 预检 1–64 个会话和终端的唯一性、所属关系、权限和流状态，再在同一事件循环内写入，不回退到独立 exec。每个 API 实例保留请求 ID 5 分钟，最多 4,096 个，满额拒收，不存命令正文。
- 预检失败整批零写；已开始写入后不可能跨主机回滚。逐项回执只表示交互终端接收输入，不代表命令退出成功。失败或回执不完整不自动重发，不清草稿。按会话编码发送，每行按回车拆分，去掉尾部多余空行；关闭末行回车时末行留在远端。沿用控制字符拦截、目录跟随与[按主机历史](../src/host/history.js)：只为成功投递且已回车的安全行记录，排重保留收藏；关闭记录、敏感模式、命中凭据规则或续行等不记录。

### 传输队列与性能

- [队列](../src/host/transfers.js)使用按加入顺序索引的记录和独立待传集合，不再每次扫描排序取下一项。取消移出待传集合，重试保留 ID 并移到队尾。清除已完成按当前筛选范围隐藏成功记录，保留活动、失败与取消项，不删已发布文件；为保证尚未取回的下载可交付，内部记录和私有临时数据可保留至服务释放。
- [流式内核](../src/host/transfer-kernel.js)在单个清单发生文件 I/O 错误后不再调度后续文件，等待在途工作退出，按已确认块计字节。复现：第二次 READ 失败后原来仍读第三个文件，确认量 8 字节；修复后 3 字节。类型不匹配仍按项报告，不强制停止无关任务；重试重新检查冲突。

[基准](../scripts/bench-stage096.mjs)和[SSH2 夹具](../scripts/stage096-sftp.mjs) · [原始报告与源码哈希](evidence/stage096-transfer.json)。Windows x64、Node v24.22.3、ssh2 1.17.0，64 KiB 块。`node --max-old-space-size=128 scripts/bench-stage096.mjs --write` 复跑，`node scripts/bench-stage096.mjs --smoke` 短测不写报告。每格一个样本，单文件单任务，含本机暂存或发布，不计握手、生成、校验、清理。客户端用临时磁盘，服务端用同进程内存；代理按方向延迟加密 TCP 数据、分别限速 8 MiB/s，不注入丢包和抖动。

| 负载 | 条件 | 上传 | 下载 |
| --- | --- | ---: | ---: |
| 2,000 × 1 KiB | 直连，串行 | 3.489 s | 5.616 s |
| 2,000 × 1 KiB | 直连，默认并发 2 | 4.366 s | 7.557 s |
| 32 MiB | 直连，自动窗口 | 98.150 MiB/s | 128.552 MiB/s |
| 32 MiB | 单向 5 ms，自动窗口 | 5.720 MiB/s | 6.877 MiB/s |
| 32 MiB | 单向 40 ms，自动窗口 | 2.456 MiB/s | 3.925 MiB/s |

单向 5 ms 的另两次下载对照：兼容窗口 1 为 0.690 MiB/s、保守窗口 4 为 2.683 MiB/s，自动档在途峰值 32。12 组共 276,627,456 字节逐文件 SHA-256 校验一致。各组事件循环 P99 最高 16.876 ms，采样 RSS 峰值 195.258 MiB；128 MiB 限制仅针对 V8 老生代。2,000 项完成列表的宿主快照耗时 4.801–7.767 ms，不含序列化及 UI 绘制。该样本小文件串行更快，不据单次结果更改默认并发或承诺加速。

### 验证记录

- `node --test test/stage096-*.test.js`：28/28，含[宿主与双编码 SSH](../test/stage096-send.test.js)、[目标与输入竞态](../test/stage096-targets.test.js)、[传输故障与队列](../test/stage096-queue.test.js)。浏览器隔离回环验证当前、全部、仅后台勾选、取消零输入、同组确认复用、生产逐次勾选、末行停留、成功清稿、焦点归还、目标关闭和刷新回当前。6 次投递请求，旧 `/commands/run` 请求 0 次。
- `npm run build:client` 连跑两次 SHA-256 一致，`node test/browser/build.mjs`、`npm run check` 通过。首轮全量中原有 Agent 随机测试密钥解析异常，单独复测 8/8；最终 `npm test` 950 项，948 通过、0 失败，跳过 Windows POSIX 执行位与可选 Linux SSH 两项。未修改已安装插件；真实双窗口、真机弱网和桌面性能仍须按[发布门槛](release-gates.md)复验。

<a id="command-workspace"></a>

## 2026-12-30 · Stage 09.5 · 快捷命令与共享草稿

[使用方法](../README.md#快捷命令与共享草稿) · [分批计划](roadmap.md#stage09-plan)。按修订范围实现 CMD-01、CMD-02、CMD-05。参数模板和收藏为增补，未把共享草稿做成远端文件编辑器。

### 存储与迁移

- [命令库和草稿接口](../src/host/command-library.js)在现有 SQLite schema 4 增设 `command_documents`，按 `library` / `draft` 各存一份有序快照。`GET /commands/library`、`GET /commands/draft` 读取，POST 要求 `baseRevision`。事务内校验、回读再提交；旧版本返回 409，损坏、缺行或写入失败不以空值覆盖。正文不写审计；疑似凭据和不支持的控制字符会阻止保存，模式检查不能识别所有秘密。
- [首次打开](../src/client/command-store.js)仅在版本为 0 时读取原浏览器命令，保留稳定 ID，继承旧全局回车设置；无旧数据才用四条内置命令。迁移失败保留旧数据，可重试或明确选择空库。并发首写只接受一份；已经清空的库不重新播种。库最多 100 组、500 条，JSON 上限 4 MiB。
- [登录命令](../src/client/login-command.js)沿用 08.5 的会话级一次性保护，只支持不超过 2,000 个 UTF-16 单元的普通命令。按 ID 读取，写入队列前后核对输入、连接和命令内容；模板、删除、失效、读取期间有键入均不自动发送。读取失败不会阻塞后续终端输入。

### 操作与限制

- [分组与卡片](../src/client/command-library.js)支持搜索、收藏、右键和键盘管理，按顺序保存，复制产生新 ID，删除分组不删命令。[模板](../src/client/command-template.js)需显式开启，支持 `{{名称}}` 独立参数，最多 16 个不同名称、每值 4,096 个 UTF-16 单元；拒绝引号、转义、管道、命令替换等复杂上下文。按 POSIX 单引号填入，不递归替换；预览不能代替对命令本身或目标程序选项的检查。
- [共享草稿](../src/client/command-draft.js)与原分屏输入框独立，终端选区只追加。编辑器在 670 px 以下上下排列，布局偏好保存在浏览器。原生全文输入框配可视区行号，未实现全文排版虚拟化。停输 1 秒、面板卸载和页面退出尝试提交，退出受浏览器 keepalive 限额限制；恢复只认已提交版本。并发修改保留本地内容，可显式追加合并。存档限 1 MiB UTF-8，单条快捷命令及单次发送限 16,384 个 UTF-16 单元，均不截断。
- [发送与确认](../src/client/tools.js)沿用可执行会话限制。共享草稿按相交整行发送，去除末尾空行；确认绑定焦点 PTY，取消、目标变化、不确定回执不删正文。普通快捷命令单屏默认独立执行，分屏或关闭末行回车走交互终端；模板运行和多行命令需核对，生产单目标另需勾选。原「全部会话」预览保留，[09.6](#command-delivery) 已将卡片和草稿统一为交互终端投递。

### 验证记录

- `node --test test/stage095-*.test.js test/stage07-targets.test.js test/stage085-login.test.js`：63/63，含本批新增 49 项。`npm run build:client` 连续构建 SHA-256 一致（`d7924a2b…`），`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 共 922 项，920 通过、0 失败，跳过 Windows 不适用的 POSIX 执行位与可选 Linux SSH。
- 隔离浏览器使用临时 SQLite、内存凭据与 ssh2 回环。重开保留分组、收藏、正文和回车选项；中文重复参数只填一次，单引号和分号按字面量预览，填入与取消不执行。选中两行、结束于第三行行首，取消无输入，确认一次收到 `echo first\recho second`，第三行保留。清空撤销后存为空名命令，重连到回环主机只收到一次 `echo keep`，末尾无回车。转存终端路径不额外发送。未使用真实凭据或操作已安装插件，真实 Desktop、异常退出和跨平台长草稿体验待验。

<a id="editor-safety"></a>

## 2026-12-30 · Stage 09.4 · 外部编辑安全增强

[使用方法](../README.md#外部编辑) · [替换与备份边界](#外置编辑的覆盖边界) · [分批计划](roadmap.md#stage09-plan)。按修订后的 LINK-08 范围实施。不是原始 10 MiB / 前 8000 字节策略，不回填原始三条 AC。

### 打开和保存

- 列表中已知超过 2 MiB 的文件禁用编辑；特殊文件不能作为普通文本编辑。只读预览不授予编辑资格。宿主重新核对普通文件类型、单跳链接目标、同一打开句柄上的大小与实际读取量，全文拒绝 NUL 和无效 UTF-8。不通过扩展名猜编码，不为大文件、二进制或非 UTF-8 文件提供强制编辑回传。
- 本地指纹和回传都要求独立的普通文件，核对链接数、设备和文件标识；重开旧受管副本也先检查实际字节。检查失败不删除已有副本。
- [格式识别](../src/host/editor-format.js)核对 UTF-8 BOM、LF / CRLF / CR 和文件末尾是否换行。相同单一格式下的行数变化不拦截；混合换行计数或排列变化保守暂停。列表只带格式摘要，不附正文或确认令牌。
- [保存与恢复](../src/host/external-editor.js)先核对远端内容。若两边均有变化，优先提示远端冲突，同时显示格式变化。通常与已核验基线比较；重开后若基线只剩摘要、远端也已变化，改为明确比较当前远端与本地版本。二进制或非 UTF-8 远端仅能查看摘要，不能覆盖或重载。
- [差异预览](../src/host/editor-conflict.js)标出 `⟨BOM⟩`、`␍`、`␊`，仍限制 40 行、每行 240 字符，超过 1 万行只显示摘要。确认绑定标签与两端版本；取消不写，重试和重连不能跳过复核。不设全局自动接受。覆盖须先备份，上传不转码，回读一致后才更新基线。

### 验证记录

- 新增 38 项全部通过：`node --test test/stage094-*.test.js` 13 项；`node --test --test-name-pattern="09[.]4" test/external-editor.test.js test/link06-kernel.test.js` 25 项。包括 2 MiB 边界、8000 字节以后出现 NUL、无效 UTF-8、短读、硬链接、类型缺失、混合换行交换顺序、确认失效、重开、备份和按原始字节回传。
- 隔离浏览器使用临时 SQLite、内存凭据、真实 ssh2 回环和 Node 脚本编辑器。2 MiB + 1 字节的样本禁用编辑，二进制样本被拒绝。同一文件先只读查看再编辑；脚本增加 BOM、LF 改为 CRLF、增加尾换行并写入中文，复核、取消和进入二次确认前远端写入均为 0。服务器未提供原子替换，确认覆盖后仍保留原 10 字节；单独确认本次降级后回读与本地 18 字节一致，远端同目录无残留暂存文件或临时备份，本机保留前版备份。
- 两次 `npm run build:client` 的 SHA-256 一致（`50627c68…`），`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 共 873 项，871 通过、0 失败、2 跳过（Windows 的 POSIX 执行位、可选 Linux OpenSSH 工作目录测试）。历史 04.7 浏览器脚本只同步超限断言，未整套重跑。未修改已安装插件，不计入真实 Desktop 签收。

<a id="file-operations"></a>

## 2026-12-30 · Stage 09.3 · 文件管理增强

[使用方法](../README.md#搜索和整理远端文件) · [分批计划](roadmap.md#stage09-plan) · 对应 FILE-05、FILE-07、FILE-11。新增搜索、点文件、统计与批量改名不回填原始验收。

### 查询和目录模型

- `POST /files/scan` 只用 SFTP，显式发起，可取消。名称与路径按子串匹配，不跟随链接；搜索遵守分屏的点文件开关，统计包含点文件，按路径累加普通文件逻辑字节。上限为 512 个目录（含起点）、32 层子目录、50,000 条原始记录、每目录 200 万名称字符、300 个匹配项、60 秒；漏读与截断明确标注，超时不冒充完整结果。
- 列表并发解析最多 4 个链接（最多 8 个 `readlink` / `stat` 请求）。保留链接权限及原始目标，目录链接按目录排序，文件链接显示目标大小，明确不存在或成环才标失效。树不展示链接节点。
- 点文件隐藏时移出表格选区和树，显式定位可重新显示。操作按会话失效源和目标缓存、重读相关分屏与展开的树，成功搬迁的路径才重写导航历史。拖动与终端草稿共用一次性同屏令牌，投放时再次验证原列表与可见项。

### 远端写入边界

- `POST /files/chmod` 先 `lstat` 排除链接，`stat` 读权限；提交时复核版本，只接受低 9 位，保留 `07000`，`setstat` 后回读，不一致即报告。`POST /files/rename-many` 以会话、目录、名称映射和源元数据生成预览版本，先整批拒绝冲突，再逐项复核和标准 `rename`，不借用临时文件名。
- `POST /files/move` 先核对真实目录路径、父链和源目标元数据；按 128 个选中项、10,000 个节点、32 层、累计路径 4 MiB 限制预览。拒绝移入自身、后代和重叠路径。目录合并只处理源中的项目，普通文件覆盖仅用 `posix-rename@openssh.com`，不支持则保留双方。链接可作为源搬移但不合并、不覆盖。只对重读为空的源目录执行 `rmdir`。
- 生产环境逐次核对。新写操作使用独占的会话文件操作锁和新通道，不自动重试；取消预览不派发写请求。180 秒操作超时、断连或中途失败后需核实两端，已完成项不回滚。SFTP v3 没有基于目录句柄的条件重命名或原子禁止跟随链接的路径操作；元数据重验不能排除检查后被其他进程换名、替换或同元数据改写。

### 验证证据

- `node --test test/stage093-*.test.js`：53/53。覆盖合并时跳过与覆盖、类型冲突、链接环与权限、陈旧预览、部分失败、扫描上限、取消、跨屏刷新和生产确认。
- 临时 SQLite、内存凭据与内存文件系统的 ssh2 回环：浏览器以生产标记连接测试主机，隐藏点文件后统计仍计入 9 个普通文件并跳过 3 个链接；`LOGS/app` 定位 `logs/app.log`。权限 `4644 → 4744`；拖入目录链接显示真实目标，Esc 取消后再确认移动；两项 F2 加中文前缀和序号，刷新后两项均选中。最后整组选中项拖到上级并取消，累计只发生 1 次 `SETSTAT`、3 次 `RENAME`。嵌套合并与原子覆盖用模拟 SFTP 注入验证，未对真实生产主机写入。
- 两次 `npm run build:client` 的 SHA-256 一致（`5e7a907e…`）；`node test/browser/build.mjs` 和 `npm run check` 通过。`npm test` 共 835 项，833 通过、0 失败、2 跳过（Windows 的 POSIX 执行位、可选的 Linux OpenSSH 工作目录测试）。未修改已安装插件或计入真实 Desktop 签收。

<a id="file-link"></a>

## 2026-12-30 · Stage 09.2 · 终端与文件双向联动

[用户指南](../README.md#终端与文件联动) · [分批计划](roadmap.md#stage09-plan) · [FILE-03](requirements/interactions.md#file-03) · [旅程](shelldock-journey.html#stage-09)

**目录来源与隔离**

- [全局设置](../src/shared/settings.js) `general.followCwd` 默认开启，走已有 SQLite 版本校验和窗口广播。文件工具栏与选项中心共用此值。切换焦点按 SSH 会话和分屏绑定目录，关闭单屏释放该屏控制器。
- [终端](../src/client/terminal-view.js)优先用 OSC 7。没有上报时，焦点分屏首次就绪、输入含回车的命令、应用经 PTY 发送命令、输出停歇后可调用 `POST /terminal/cwd {sessionId, terminalId}`。SSE `submitted` 只携带终端编号和事件类型，不含输入。输出防抖 450 ms，分屏采样间隔至少 2 秒；失焦、关闭、收到 OSC 7 后停止探测。
- [宿主](../src/host/terminal.js)核对终端归属、已保存主机及 `execEnabled`。通过同一 SSH 连接执行[固定只读探测](../src/host/terminal-cwd.js)，不往交互终端注入 `pwd`、钩子或用户选中的文本。需要 Linux `/proc`、可识别的 OpenSSH 进程关系及 `/usr/bin/python3 -I -S -B`。按连接内 PTY 数量、启动顺序与进程身份核对前台目录，拒绝不确定的对应关系。每连接合并请求，服务最多同时 4 个探测，2 秒超时，输出上限 64 KiB；不支持或受限时返回空目录并退避，解释器不可执行时本连接停用回退。
- **边界**：非 Linux 无 OSC 7、禁用 exec、临时会话、受限 `/proc`、身份切换、tmux/screen、嵌套 SSH 等情形不能保证识别当前目录。回退不尝试提高权限或跨连接猜测；不能确认时维持手动浏览。OSC 7 是终端报告的路径，不是远端身份凭据。

**文件与命令**

- [目录控制器](../src/client/file-browser-model.js)只在 SFTP 读取成功后提交跟随、收藏跳转或反查的结果。普通输出、相同 cwd、面板重新挂载不会撤销手动浏览。读取失败保留原目录、筛选与选择；新导航、分屏切换和断线可取消旧请求。每屏保留 20 个近期目录；[收藏](../src/client/file-places.js)按主机 ID 存在浏览器本地，不保存临时连接的目录。
- [选区反查](../src/client/file-link.js)把单行内容当作字面路径；相对路径使用源分屏 cwd，`~/` 使用 SFTP 起始目录。先打开目录，普通文件则打开父目录并选中目标行。路径不做 Shell 展开。
- [路径拖放](../src/client/terminal-path.js)使用同窗口、同会话、同分屏的一次性令牌。拖到终端或命令栏只修改草稿，保留原文和选区。右键可复制绝对路径或插入 POSIX 单引号参数；进入目录仅在空草稿生成 `cd`。插入拒绝控制字符，不直接调用执行接口。

**隔离验证**

- `SHELLDOCK_LINUX_CWD_TEST=1 node --test test/stage092-*.test.js`：33/33 通过。覆盖[探测与权限](../test/stage092-cwd.test.js)、[跟随与收藏](../test/stage092-places.test.js)、[终端拖放](../test/stage092-terminal.test.js)、[反查与分屏释放](../test/stage092-link.test.js)。可选实测需要隔离的 Linux 环境（本机为 WSL Ubuntu）、root 启动临时回环 sshd、UID 1000 普通账户和 OpenSSH 工具。验证双 PTY、前台目录变化、嵌套 SSH / su 拒绝、关闭分屏后身份保持和普通用户读取。**实际插件探测不要求 root**。
- 浏览器使用临时 SQLite、内存凭据、ssh2 回环与模拟 Shell。验证拖入保留 `cat` 草稿、空草稿生成 `cd`、按 Enter 前 PTY 收到 0 字节；手动浏览后 `ls` 不拉回，开关立即生效，收藏可回访，终端选区定位并选中 `sample.json`，切换或关闭分屏不串目录。不存在的目录保留原选择。另以无 OSC 7、无回显和模拟探测响应验证提交触发、停用和恢复。两组回环 SFTP 写请求均为 0。
- `npm run build:client` 两次产物 SHA-256 一致（`ec5b53e0…`），`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 共 782 项，780 通过、0 失败、2 跳过（Windows 不适用的 POSIX 执行位、已单独运行的 Linux 实测）。真实 DSH Desktop 与更多 Shell/服务端组合待验，不回填原始 AC。

<a id="file-view"></a>

## 2026-12-30 · Stage 09.1 · 文件只读查看

[第九站六批计划](roadmap.md#stage09-plan) · [用户指南](../README.md#只读查看) · [旅程演示](shelldock-journey.html#stage-09)

**查看与编辑分开。** 单个普通文件支持双击、Enter、工具栏和右键菜单。预览弹窗绑定发起会话和绝对路径，关闭时取消请求，忽略迟到响应。预览不调用外部编辑器、不创建本地受管副本、不监听保存、不入传输队列。要修改文件，退出预览后使用原有外部编辑流程，不能拿查看结果当作写入基线。

- **只读通道**：[路由](../src/host/api-remote.js) `POST /files/view` 接收 `{sessionId,path,page?,version?}`，段号从 0 开始，续读携带版本。响应禁止缓存。独立 [SFTP 读取](../src/host/file-view.js) 只用 `r` 打开普通文件，拒绝末端符号链接、目录和特殊文件。核对路径与句柄元数据，检测到变化后停止，允许从头重新读取。15 秒超时或中断后清理句柄和通道。
- **文本与日志**：检查最多 4 KiB 文件头和目标段，名义段长 64 KiB，边界向前对齐 UTF-8 码点（至多 3 字节）。拒绝 NUL 和无效 UTF-8。页面显示实际字节范围，可直达首尾或跳到指定段。查找只覆盖当前显示内容，保留关键词和大小写选项，不下载整份日志进行搜索，不承诺跨段匹配或实时追尾。
- **显示安全**：[查看器](../src/client/file-view.js) 将 HTML、Markdown 和 SVG 作为文本显示。完整单段 JSON 才能格式化；[文本模型](../src/client/file-view-model.js) 校验语法后只调整空白，保留数字原貌、重复键和转义。超过 64 层或展开超过 512 Ki 个 UTF-16 代码单元时仍显示原文。图片按文件头识别 PNG、JPEG、WebP，限 4 MiB、1600 万像素；不能确认尺寸或浏览器解码失败时提示，不调用系统程序。
- **限制**：版本依据路径、大小、修改时间等元数据，不是内容快照。SFTP 时间精度有限，同一秒内等长替换可能无法识别。未读取的段未做编码校验；分段不会保证一行完整。外部编辑的编码与回传限制不因预览改变。

**隔离验证**

- `node --test test/stage091-*.test.js`：23/23 通过。[宿主 15 项](../test/stage091-view.test.js)覆盖 HTTP、真实 ssh2/SFTP 回环、模拟 1 TiB 随机段读取、跨段字符、版本变化、图片上限、断开和超时；[模型 8 项](../test/stage091-view-model.test.js)覆盖 JSON 精度、展开限制、字面匹配与 Unicode 下标。
- 浏览器使用临时 SQLite、内存凭据和本机 ssh2 回环。144 KiB 合成日志按第 1 → 3 → 2 段跳转，查找 `error` 分别匹配 4、1、4 项；首段切换区分大小写后为 0。另核对超大整数 JSON 格式化和还原、Markdown 脚本仅显示原文、240×144 PNG 原始尺寸、二进制拒绝和空文件。8 次预览请求均以只读方式打开，8 次关闭，远端写入 0、外部编辑操作请求 0。
- `npm run build:client` 连续两次 SHA-256 一致（`de74a261…`），`node test/browser/build.mjs` 和 `npm run check` 通过。`npm test` 共 749 项，748 通过，0 失败，Windows 跳过 1 项 POSIX 执行位检查。
- 本批为新增体验，不回填第九站原始 22 项 / 67 条 AC。真实 DSH Desktop、不同 SFTP 服务端、弱网大文件与真实图片兼容性仍待复核。

<a id="connection-import"></a>

## 2026-12-30 · Stage 08.6 · 连接配置导入与去重

本批在 IMP-01、IMP-06 与 IMP-07 文本部分之外，提前实现 Xshell 和 FinalShell 的手动导入。只处理 SSH 连接配置，不提供外部客户端密码或密钥库迁移。不会后台查找、改写第三方数据目录，也不会试连。

### 可用来源与边界

- [客户端会话](../src/host/import-clients.js)：Xshell 按 INI 段和键白名单提取连接、会话与认证字段，缺协议按 SSH、缺端口按 22，公钥转待选私钥。支持 UTF-8、UTF-16 与 GBK。[XTS](../src/host/import-xts.js) 在内存读取标准 ZIP 中储存或 Deflate 的 `.xsh` 条目，检查路径、大小、CRC 与中央目录，不解包到磁盘；展开总量上限 32 MiB。加密、损坏、无会话或非标准容器请改选原始 Sessions。
- FinalShell 选 `conn` 或 `*_connect_config.json`，结合 `folder.json` 的文件夹名、ID 与父 ID 还原目录。映射损坏时保留上传目录并提示。识别 `type:100` / SSH、`user_name`、`authentication_type:1/2`（密码/私钥）以及 `enable_monitor` 等监控开关，显式关闭时禁用 exec。非 SSH 或未知协议跳过；未识别的认证不猜测。未迁移源时间、代理、转发、命令或外观偏好。
- [OpenSSH](../src/host/import-openssh.js)：每个具体别名一行，通配与否定匹配、首值优先、令牌展开、首个 IdentityFile 和末跳 ProxyJump。Include 仅匹配上传集合（相对目录、glob、最多 16 层、256 次读取、展开后 10000 行）；点默认配置只读宿主 `~/.ssh/config`，需要 Include 时请手选文件夹。不会执行 Match、ProxyCommand、转发或命令。只关联唯一候选，取消勾选、歧义、循环或不支持的跳板在预览中提示不设置。
- [表格](../src/host/import-table.js)：前十行匹配中英文主机列，支持 `sep=`、引号、跨行、分号、Tab、逗号、`user@host`、`[IPv6]:port` 及双向斜杠分层。空名称回退地址；没有用户名时可在读文件前填写默认值。双语 CSV 模板可回读。XLSX、XLS、ODS 尚不支持。旧连接数组 / `{hosts:[...]}` JSON 每文件保留 2 MiB、2000 条限制，不导入秘密列。

### 预览、确认与敏感数据

- [导入弹窗](../src/client/import-dialog.js) 记忆本次运行最后手选的来源。多选同一格式；文件夹模式仅发送匹配的配置文件，最多 10000 个、合计 10 MiB。文件按字节传给宿主，**Base64 并非加密**。只向可信宿主发送配置，尤其是包含表格明码密码的文件。导入不等于加密备份。
- [导入计划](../src/host/import-plan.js) 按规范地址、端口、区分大小写的用户名跨目录去重，并保留同级同名保护。新接口的预览令牌绑定请求与解析结果；确认时重新校验，按来源顺序只建勾选行及需要的祖先，目录写入同一 SQLite 事务。来源、行号、说明、未选/已存在/重复/跳过/失败按页展示；成功后在管理器定位首条。旧 `{filename,text}` 接口仍按原元数据契约工作。
- 外部客户端仅映射允许字段，不解密认证信息。新接口的私钥路径只作预览提示，私钥行存空字符串而非 Agent 使用的 NULL；选定本机私钥前拒绝 SSH 和保存口令。表格密码默认丢弃，仅用户显式选择后将选中密码认证行的原值写入 DSH 凭据服务。密码通过请求内 WeakMap 关联，不进入预览、报告或 SQLite。新凭据回读核对，异步操作后在事务里重验目录；出错时逆序补偿，清除失败明确报告。此补偿不承诺跨进程崩溃的分布式事务。

### 验证

- `node --test test/imports.test.js test/stage086-*.test.js`：68 项全部通过。解析、编码、XTS、目录、身份、跳板、预览绑定、撤选、私钥状态、模板回读、模拟凭据写入及 SQL 中途失败、目录并发变化，含原导入回归。
- `npm run build:client` 两次产物 SHA-256 一致（`6e4e2313…`）；`node test/browser/build.mjs`、`npm run check` 通过；`npm test` 共 726 项，725 通过、0 失败，Windows 跳过 1 项 POSIX 执行位测试。
- 隔离浏览器、临时 SQLite、内存凭据：多选 Xshell SSH/Telnet，回车和空格勾选、导入公钥行并定位；FinalShell 目录恢复为“研发”，端口 2201，exec 关闭；CSV 跨来源重名地址识别、掩码与默认不保存，取消后目录不变；OpenSSH 取消勾选末跳后目标无跳板引用。仅用合成样本，未读取真实配置、未修改安装版或验证各客户端实际版本。

<a id="host-access"></a>

## 2026-12-30 · Stage 08.5 · SSH Agent、登录命令与终端继承

基线 `4afeade`。对应 [AUTH-06](requirements/acceptance.md#auth-06)、[AUTH-07](requirements/acceptance.md#auth-07) 和 [AUTH-08](requirements/acceptance.md#auth-08)。

- [Agent](../src/host/ssh-agent.js) / [连接服务](../src/host/connections.js)：保留 schema 4 的约束，Agent 使用公钥认证行（`privateKey`、`private_key_path IS NULL`，区别于待选私钥的空字符串、`options.agent.address`），对外 `authType: agent`。配置损坏时拒绝认证，不回退到文件或密码。`POST /hosts/agent-keys` 仅返回公钥类型、SHA-256 指纹和注释。每次认证重新获取有序身份，由本地 Agent 签名，禁用转发，跳板与目标分别处理。仅支持 OpenSSH Agent 协议，不调用 Pageant 或系统命令。
- [登录命令](../src/client/login-command.js)：在浏览器本地快捷命令库为旧项补稳定 ID。主机及会话快照只有 `loginCommandId`，不存正文。SSH 通道申请与 Shell 就绪分开；[终端服务](../src/host/terminal.js) 在绑定通道后发 `ready`，也通知迟到的 SSE 订阅者。首分屏按会话去重，写入前复查命令和目标；失效、已删除或结果不确定不重放。使用交互终端编码和原有目录跟随路径，不启用额外 exec，也不写本地输入历史。
- [编辑器](../src/client/host-access.js) / [主机选项](../src/host/host-options.js)：显示终端生效值，重置后不持久化 `inherit` 覆盖项；分屏使用会话快照。命令工具默认保留单窗执行结果；关闭末行回车时必须有就绪的交互终端，不降级到独立 exec。

**隔离回环**：临时 Windows 命名管道、测试密钥、真实 `ssh2` 服务、临时 SQLite 和内存凭据服务。浏览器切换 Agent 后探测次数为 0；主动检测显示指纹和注释，信任主机前签名为 0。使用 Agent 登录后凭据记录为 0。首分屏收到 `cd /home/tester/projects` 与 `pwd`，工作目录实际改变，第二分屏输入为空。恢复全局后原两屏保持 GBK / vt100，重连两屏使用 UTF-8 / xterm-256color；关闭回车仅末行不执行。删除命令再重连，两屏均无输入且有跳过提示。更改为不存在的测试管道后旧会话保留，重连失败可直达 SSH 认证设置。未接入用户实际 Agent 或生产主机；未在 macOS、Linux 或已安装 Desktop 插件上实测。

**回归**：`node --test test/stage085-*.test.js` 20/20 通过。`npm run build:client` 重建前后产物 SHA-256 一致；`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 664 项，663 通过、0 失败，Windows 跳过 1 项 POSIX 执行位检查。

<a id="host-lifecycle"></a>

## 2026-12-30 · Stage 08.4 · 复制连接与回收站

基线 `11acde2`。对应 [CON-12](requirements/acceptance.md#con-12)、[CON-13](requirements/acceptance.md#con-13) 和 [CON-14](requirements/acceptance.md#con-14)。按[第八站修订范围](roadmap.md#stage-08--服务器与连接管理)，凭据复制改为显式选择。

- [复制服务](../src/host/clone-host.js)：`POST /hosts/clone` 只从活动记录读取配置，按主机到逐级跳板的 ID 和版本核对预览。各自原目录追加唯一名称、ID 和创建时间，重映射链路，保留代理、终端、exec 及私钥路径，不继承最近连接或命令历史。每次默认不写凭据；显式选择后分配独立凭据键，读取、写入或校验失败时撤销本次写入，整条链在一个 SQLite 事务中发布。
- [回收站](../src/host/recycle.js)：`/hosts/preview-delete` 反向遍历活动引用，删除和彻底删除均重验依赖清单，不改动引用者。软删除保留凭据，沿用历史清理触发器；`/hosts/restore` 保留 ID，原文件夹不可用时退回根目录，重名需改名。`/hosts/purge` 仅接受已删除项，须逐项确认、凭据服务可读、删除后回读为空，再移除数据库记录。失败时尝试恢复并回读原凭据；补偿失败单独报告。两个存储不具备跨服务崩溃原子性。
- [管理器](../src/client/host-actions.js)：复制或恢复后定位新行；回收站主机不能连接、批量选择或复制凭据。旧草稿仍可无原凭据另存。副本独立保留本地环境、标签及收藏；彻底删除同样不终止既有会话，生产主机仅保留本地 ID 对应的生产保护标记，防止其他窗口的在用会话丢失风险提示。

**隔离验证**：使用临时 SQLite、内存凭据服务和真实 `ssh2` 回环。在浏览器建立三层链，默认复制后凭据仍为 3 条，取消不新增记录，显式复制后为 6 条。删除预览列出直接及间接引用，重名恢复被拒后改名成功。恢复的网关和独立网关副本均不重输密码登录，得到两个 Shell。取消彻底删除保留 6 条凭据，确认后仅剩 5 条，原链再连报 `JUMP_HOST_UNAVAILABLE`。多跳转发由测试替身验证，未接入用户的主机或真实凭据服务，不作为 Desktop 整体验收。

**回归**：`npm run build:client` 两次产物 SHA-256 一致，`node test/browser/build.mjs`、`npm run check` 通过。新增专项 22/22，`npm test` 共 644 项，643 通过、0 失败、1 项因 Windows 不提供 POSIX 执行位跳过。覆盖预览过期、凭据写入和删除回读、SQL 回滚、并发删除跳板、生产标记保护。

<a id="catalog-batch"></a>

## 2026-12-30 · Stage 08.3 · 连接管理器批量操作

基线 `c7bd0a2`。对应 [CON-08 多选与批量连接](requirements/acceptance.md#con-08) 和 [CON-10 拖放](requirements/acceptance.md#con-10)。

- **选择与预览。** [批量控件](../src/client/catalog-batch.js)按类型和 ID 记录勾选，与编辑、重命名、删除所用的焦点行分离。全选与反选只影响可见有效行；筛选和折叠不丢失隐藏选择，预览中标明隐藏项。连接和标记不展开文件夹。超过 10 台有效主机、涉及生产或隐藏选择时，先展示连接预览；生产目标需额外勾选。目录、标记或可见范围变化可使预览失效。
- **认证与结果。** [连接队列](../src/client/connection-batch.js)最多并行处理 3 台主机。需要交互时，同一台主机从密码或私钥口令、指纹核对到重试独占提示窗口，已有凭据可直接使用。新输入不记住、不跨主机复用。传入主机版本号，宿主在读取凭据、建链和会话登记时核验；已变更的指纹不允许覆盖。仅成功会话生成标签，跳过单台不影响其余；停止未完成连接按尝试 ID 取消，迟到的成功会话断开。逐台显示成功、失败或跳过，成功项不因停止而断开。
- **移动。** [宿主事务](../src/host/connections.js)经 `POST /catalog/move-many` 接收带版本号的节点引用、目标和 `inside/before/after`。文件夹与主机沿用各自的顺序；按当前可见顺序移动，隐藏项随后按勾选顺序追加。只移动选中子树的最高节点，生产后代也进入核对范围。目标失效、同名、循环或写入失败则整批回滚。移入后返回默认排序并展开目标路径。
- **标记。** 仅收藏、环境和标签可以批量编辑，预览列出变更前后值，无变化项单列。标记写入沿用浏览器本地存储，校验通过后一次写入；存储失败不提交页面状态。不批量修改登录身份、认证、代理或其它连接配置。

**验证。** `node --test test/stage08-batch.test.js test/stage08-move.test.js test/stage08-queue.test.js` 覆盖选择与过期预览、各类落点、SQLite 故障回滚、握手期间版本变更、交互串行、并发上限和停止。隔离浏览器使用临时 SQLite、内存凭据服务及同一本机 ssh2 回环端点的 12 条主机记录。选中 11 台可见主机和 2 个文件夹，在预览中取消，零启动；10 台直接进入认证，跳过首台并连接第二台后停止，结果 1 成功、9 跳过。另验两台生产主机核对、逐台提示、跨筛选标记、反选与父子混选拖放；拖放后仍为 12 台，层级正确。关闭后会话和新增凭据均为 0。未安装到当前 DSH Desktop，未做公网验收。

**全量回归。** 连续两次 `npm run build:client` 的 SHA-256 一致；`node test/browser/build.mjs`、`npm run check`、`npm test` 均退出 0。622 项中 621 通过、0 失败，Windows 跳过 1 项 POSIX 执行位检查。

<a id="host-directory"></a>

## 2026-12-30 · Stage 08.2 · 服务器目录与生产环境核对

基线 `5975a78`。本批交付[第八站](roadmap.md#stage-08--服务器与连接管理)的目录与环境提示，不含批量修改、回收站、认证和导入扩展。

- **本地标记。** [标记模型](../src/client/host-marks.js)沿用站点本地存储 `shelldock.hostMarks`，按已保存主机 ID 关联，不按地址猜测，不进入 SQLite、凭据或同步存档。兼容旧收藏与环境记录，损坏条目只保留合法字段；同源窗口监听存储变化。标记仅作本机提示，换浏览器或清除站点数据后不能依赖它判断环境。
- **筛选与搜索。** [侧栏和管理器](../src/client/app.js)共用[筛选和标签控件](../src/client/host-directory.js)，各自保留视图条件。收藏、环境（含未标记）、完整标签与多词搜索取交集，搜索可跨主机字段、分组路径、环境和标签。筛选跨目录平铺，不改变树的展开状态；管理器切换文件夹退出搜索与筛选。移除最后一个命中标签不会自动放宽条件。命令面板可搜备注但不直接展示备注，保留既有会话与已存主机优先级。
- **生产提醒。** 明确标记为生产的主机会在欢迎页、目录、命令面板、登录和指纹对话框、会话标签、窗口标题、终端和文件面板显示文字。对比分屏分别取各自主机的环境。已有批量命令预览继续展示目标环境并在提交前复核。临时直连无主机 ID，不继承同地址标记。
- **高风险文件操作。** [删除和受管编辑](../src/client/file-browser.js)、[上传覆盖](../src/client/transfer-dialog.js)在原有确认框中列出生产连接及远端目标，勾选核对后才允许继续删除、覆盖、重建或非原子回传。勾选仅对当前操作有效。上传跳过、下载和纯本地操作不要求此勾选。[重试冲突](../src/host/transfers.js)返回实际预览会话 ID，防止重连后用旧 ID 或当前焦点标签判断生产环境。这是客户端确认措施，不是远端权限控制，也不拦截终端命令。

**验证。** `node --test test/stage08-*.test.js test/transfers.test.js` 覆盖旧格式与异常数据、Unicode 标签、跨字段检索、命令面板输入法、生产与非生产确认、同标签重连后的冲突归属。隔离浏览器使用临时 SQLite、内存凭据和回环 ssh2/SFTP：三台测试主机验证组合空态、清除恢复、移除筛选标签和重载持久化。同地址同账号的生产与测试会话并排显示正确；生产删除未勾选时禁用，勾选后可用，取消重开恢复禁用，改为测试环境后不再要求勾选。未执行删除。关闭后活动会话、保存凭据与额外 exec 均为 0。未修改已安装插件，未做真实 DSH Desktop 或公网验收。

**全量回归。** `npm run build:client` 前后产物 SHA-256 一致。`node test/browser/build.mjs`、`npm run check` 和 `npm test` 均退出 0；599 项中 598 通过、0 失败，Windows 跳过 1 项 POSIX 执行位检查。

<a id="quick-connect"></a>

## 2026-12-30 · Stage 08.1 · 命令面板临时 SSH 直连

基线 `b76657f`。交付[第八站](roadmap.md#stage-08--服务器与连接管理)的新增入口，不代表第八站原始 12 项 / 37 条 AC 已全部验收。

- **选择目标。** [命令面板](../src/client/palette.js)保留已有结果的顺序，另列「临时直连」。浏览器和宿主共用[地址解析器](../src/shared/quick-connect.js)：ASCII 用户名和主机名、十进制 IPv4、带方括号的 IPv6；端口 1–65535，默认 22。拒绝 URL、内嵌密码、空白、非法端口及无括号 IPv6，不把地址交给 Shell 解析。
- **身份和信任。** [连接服务](../src/host/connections.js)接受 `POST /hosts/connect` 的 `quickTarget`、`password`、`attemptId`、`transferKey` 与可选 `challengeId`，不能混入主机 ID 或高级选项。只按输入的账号密码直连，不读取保存的凭据，不套用代理、跳板或额外 exec。已信任的密钥不匹配时阻止登录；未知密钥先返回指纹，确认前不向 SSH 服务器发送用户凭据。确认绑定账号、地址、端口和标签，10 分钟内单次使用，不写入 `known_hosts`。密钥变化或授权过期须重新核对。
- **会话边界。** [标签与重连](../src/client/app.js)仅保留非敏感目标描述，临时会话没有已存主机 ID。不写主机、最近连接、凭据或本机命令历史；这不改变远端 Shell 自身的历史策略。支持终端与 SFTP，重连需重新输入密码；传输重试按标签和目标隔离。受管外部编辑要求稳定主机 ID，临时标签不开放此操作。
- **复验。** `node --test test/stage08-quick-connect.test.js test/stage08-connections.test.js test/stage07-command-input.test.js` 覆盖解析、键盘与输入法、临时信任、已存连接兼容、认证失败、取消、传输隔离和命令历史。隔离浏览器使用临时 SQLite、内存凭据服务和本机 ssh2 服务器：从欢迎页和工作台打开面板，验证非法端口、取消登录、拒绝指纹、密码错误后重试。独立核对夹具公钥指纹，执行 `pwd` 返回 `/home/tester`，`exit` 后原标签重连获得新会话并保留主屏。关闭后会话、主机、已存指纹、凭据、本机历史请求与额外 exec 命令均为 0。未修改已安装插件，未做真实桌面或公网验收。

**全量回归。** `npm run build:client` 前后产物摘要一致；`node test/browser/build.mjs`、`npm run check`、`npm test` 退出 0。581 项中 580 通过、0 失败，Windows 跳过 1 项 POSIX 执行位检查。

<a id="terminal-quality"></a>

## 2026-12-29 · Stage 07.5 · 终端质量回放与输入法修复

基线 `e11594e`（07.4.5）。本批不增加偏好，也不勾选原始 AC；交付的是输入法缺陷修复和可重复回放。**19 项检查全过只代表下述隔离条件；真实桌面、真实系统输入法候选窗与 8 小时长稳仍未签收。**

### 已修复的行为

- **输入法预编辑。** [终端视图](../src/client/terminal-view.js)在组合期间把草稿显示为可见的 `.xd-term-preedit`，输入区保持透明，不再只靠隐藏 textarea 猜状态。[样式](../src/client/polish.css)给预编辑单独的背景、前景和层级。`compositionupdate` 替换草稿；`compositionstart` 清掉旧捕获。
- **失焦误提交。** 原实现于 `compositionend` 立即发送 `event.data`。Chromium 在失焦时先发带拼音草稿的 `compositionend`，再发 `blur`，所以未确认的 `zhong` 会进入 Shell。现改为同一任务内只记下待提交文本，延后一个任务发送；`blur`、组合中 `Escape`、后续组合开始和组件卸载都会取消待提交。合成输入结束后的 `input` 与定时器按同一文本去重，每次真实提交只发送一次；非组合回退输入仍可发送。失焦同时清空隐藏捕获区。
- **构建。** 重新生成 [client.js](../client.js)；连续两次 `npm run build:client` 的产出摘要一致。

### 可重复回放

[回放夹具](../test/browser/stage07-fixture.mjs)在临时数据目录启动真实 ShellDock 宿主服务、内存 vault、HTTP 与 headless Chromium（`zh-CN`、暗色、1600 × 1000）；只注入测试用 `window.__q7` 事件钩子。Chromium 通过全局 CDP 合成输入法事件，不读取桌面配置。[容器脚本](../test/browser/start-stage07-quality-container.sh)启动一次性 Alpine 3.22 OpenSSH 夹具，仅绑定 `127.0.0.1`；测试凭据 `root/quality` 只属于该容器。[回放脚本](../test/browser/verify-stage07-quality.mjs)按真实 SSH 会话逐项断言，失败时报告窗口、分屏、编码、序列与屏幕尾部；不可达端点默认 `SKIP`，`SD07_REQUIRE=1` 则失败。原始样本见[最终证据](evidence/stage07-quality-report.json)。

```sh
sh test/browser/start-stage07-quality-container.sh
SD07_REQUIRE=1 SD07_SOAK_MINUTES=1 SD07_REPORT=.tmp-stage07-quality/report.json node test/browser/verify-stage07-quality.mjs
```

最终回放环境：Windows 10.0.19045 x64、Node v24.22.3、Chrome 159.0.8154.113 headless、i5-13400（16 线程）、32 GiB、DPR 1；基线 `e11594e` 加本批未提交改动。远端为同机 Docker 内 Alpine 3.22（Linux 6.18.58.1-microsoft-standard-WSL2 x86_64）、Vim 9.1、tmux 3.5a、htop 3.4.1。**样本是隔离回环，不是公网 RTT 或真实 DSH Desktop 验收。**

### 实测结果（19/19 项通过）

| 场景 | 本次观察 |
| --- | --- |
| 中文输入法 | CDP 合成组合：预编辑有可见背景且位于分屏内；更新替换草稿；提交只发送一次；`Escape` 与失焦均不发送；中文提交保持原字；连续两次组合各提交一次。仅覆盖浏览器事件语义，不替代真实系统 IME 候选窗复验。 |
| 宽字符与 Emoji | 纯文本回显与 Vim 插入模式均往返 `A中😀B`；Vim 保存文件读回 UTF-8 `41e4b8adf09f9880420a`。 |
| top / htop / tmux | top、htop 出现进程/资源栏，`q` 后回到可输入 Shell。tmux 内中文输入成功；视口 1600 × 1000 → 1180 × 800 后 PTY 92 × 53 → 118 × 39，tmux 面板 92 × 52 → 118 × 38，宽度随响应式布局增大；恢复视口后 PTY 复原；`Ctrl-b d` 后会话仍存在。 |
| 快速输出 | `seq 1 40000` 起至看到尾部标记共 1462 ms；屏幕含 `40000` 与标记；其后持续输出中仍能输入，两次 `Ctrl+C` 取消后继续执行命令，无页面异常、仍为单分屏。 |
| 缩放重排 | 1600 × 1000 → 1120 × 720 时 PTY 92 × 53 → 110 × 34；含 `中文😀` 的历史仍在，无替换字符，恢复视口后网格复原。 |
| UTF-8 ↔ GB18030 | 切到 GB18030 并重连后新终端生效；键入 `中文GB` 的远端文件字节为 `d6d0cec44742`；远端发出 `中文😀GB` 的 GB18030 字节 `d6d0cec49439fc364742`，屏幕正确显示；切回 UTF-8、再次重连后中文输入输出恢复。 |
| 真实断线 | 容器内结束匹配 `sshd-session: root@pts` 的 Shell 会话子进程后，宿主活动终端归零、标签为 `disconnected`，旧画面仍保留断线前标记与历史；点行内「重新连接」出现新终端 ID，并可继续执行命令。 |
| 多会话与四分屏 | 逐个打开后共 10 会话/10 标签；当前标签拆为 4 分屏并新开 3 个 Shell（共 13 终端），4 个分屏均持续输出（1.5 s 内各自 `seq` 增 69–70），其余会话保持打开；高频输出下 4 个分屏在 `Ctrl+C` 后均可继续输入。 |

**输入处理延迟。** 升序取第 ⌈0.95 × N⌉ 项，原始逐次样本在证据 JSON；计时从键盘 `keydown` 被页面钩子捕获到经包装的 `fetch('/terminal/input')` 发出，不含网络 RTT、远端回显或绘制完成。

| 场景 | 样本 N | 超时 | P50 | P95 | 最慢 | 候选门槛 P95 ≤ 30 ms |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 空闲单分屏 | 100 | 0 | 0.3 ms | 0.5 ms | 1.1 ms | 本次隔离样本通过；门槛未冻结 |
| 10 会话、四分屏持续输出 | 100 | 0 | 0.3 ms | 7.5 ms | 85.7 ms | 本次隔离样本通过；最慢值明显高于 P95，不作尾延迟承诺 |

**断线与多分屏其他耗时。** 连续打开其余 9 会话的循环耗时 2302 ms（含每次固定等待，不是单会话连接延迟统计）。分屏焦点点击到 `data-focused=true` 6 次为 157.97–186.45 ms，含测试固定 90 ms 等待，样本少于 100，**不能直接对应发布门槛的会话切换 P95**。

**长稳只做了 1 分钟冒烟，不是 8 小时结论。** `SD07_SOAK_MINUTES=1` 在[停止四路负载后](../test/browser/verify-stage07-quality.mjs#L565-L577)保持 10 个会话、13 个终端，仅在活动分屏持续输出，每约 5 s 采样，共 11 次：Node RSS 141.8–152.9 MiB（起 142.2、末 152.9），堆 56.8–66.5 MiB，渲染进程 JS 堆 24.4–52.9 MiB，Node 活动句柄始终 24、活动请求 0，进程 CPU 1.1%–4.3%，终端始终 13、会话 10，终端 `seq` 合计 2308→3450，页面异常 0。8 键延迟探针的 P95 在 0.4–85.7 ms 间波动（8 个样本不足以作为输入门槛分位统计）。单次上升不能判定泄漏，也不能推断 8 小时趋势；8 小时内存/句柄/通道/CPU 与事件延迟曲线仍待测。

### 回归

`npm run check`、`npm test`、`npm run build:client` 与 `node test/browser/build.mjs` 均退出 0；`npm test` 559 项中 558 通过、0 失败、1 项 Windows 跳过 POSIX 执行位。新增回放为独立浏览器验证，不改变原始 AC 统计；真实桌面、系统输入法、8 小时长稳和公网条件仍按[发布门槛](release-gates.md)待验。

<a id="sftp-performance"></a>

## 2026-12-29 · Stage 07.4.1–07.4.5 · SFTP 文件性能专项

基线 `5ed745d`（07.4）。这五批是对既有文件功能的改进，不增加原始需求或桌面签收数。后续已完成 [07.5 终端质量专项](stage07-plan.md)。

### 已实现的行为和限制

- **07.4.1 · 传输。** [内核](../src/host/transfer-kernel.js)按 64 KiB 逻辑块并发收发，按偏移写入，处理短读、短写和乱序。共享池最多 64 块（4 MiB，不含 SSH 库、目录、清单或系统缓存）。同目录连续、无已知冲突且无潜在别名的单块文件最多 4 个并行。停止调度后等待在途块结束，完整文件才发布；已发布的其他文件不回滚。外部编辑回传保留原有版本和备份流程。
- **07.4.2 · 目录。** [缓存](../src/client/directory-cache.js)按 API 和会话隔离，同路径合并请求；每会话最多 24 份列表、合计 50,000 项。进入缓存目录仍向服务器核对；5 秒后切回面板或窗口可触发重验，60 秒后不再复用旧快照。文件变更、编辑回执和断线按范围失效。[通道池](../src/host/directory-channel.js)每个 SSH 客户端最多 2 路目录读取，只留 1 个空闲通道，60 秒释放；独立 SFTP 操作可让其提前释放。
- **07.4.3 · 首批与预取。** [后端](../src/host/directory-list.js)重叠 REALPATH 和 OPENDIR，按句柄逐批 READDIR；`/files/list?stream=1` 以 NDJSON 发送批次，旧 JSON 调用仍可用。最多并行探测 4 个链接；[客户端](../src/client/directory-stream.js)只有收到完整 `done` 帧才确认列表，断流不当成功。悬停或键盘聚焦 180 ms 后预取，父目录空闲 800 ms 尝试预取；每会话一次只预取一个目录，触发间隔至少 450 ms，可关闭。
- **07.4.4 · 浏览。** [视图](../src/client/directory-view.js)超过 96 项时只绘制可见行、前后缓冲及必要焦点行。新路径短暂冻结旧界面，等待超过 150 ms 再提示。手动刷新绕过缓存并保留已显示的完整列表，不让首批数据缩短滚动区。缓存、部分结果和旧事件不可用于写操作。
- **07.4.5 · 设置。** [自适应窗口](../src/host/transfer-window.js)按吞吐与响应调整。智能下载 8 路起、上限 32，上传 4 路起、上限 16。失败后缩窗，不自动重放结果未知的写入。兼容 / 保守 / 高速分别为 1 / 4 / 32 路；自定义各方向 1–64。启动时已限速的任务最多 4 路。[限速](../src/host/transfer-bandwidth.js)按方向在队列任务间共享，0 不限；取消会唤醒等待者。字节进度通知节流至每 250 ms 至多一次，逐项发布回执和终态不节流。新增 6 项，合计 44 项 / 5 组；允许完整旧版 v4 设置组，残缺组仍拒绝。

### 复测结果

**模拟高延迟，非公网测速。** 同一 2 MiB 随机文件，每次 READ 回调延迟 80 ms，分 32 块，由实际下载内核写至本机临时文件。三次均逐字节一致；计时为本次样本，不模拟链路带宽上限。

| 模式 | 峰值在途块 | 用时 | 吞吐 |
| --- | ---: | ---: | ---: |
| 兼容 | 1 | 2,997 ms | 683 KiB/s |
| 智能（默认） | 10 | 374 ms | 5,477 KiB/s |
| 高速 | 32 | 90 ms | 22,818 KiB/s |

目录使用实际控制器及路由，模拟每个 SFTP 操作延迟 80 ms。旧版等到全部完成才有列表。新版首批指控制器提供可见数据，不含网络建连及浏览器绘制；缓存命中同步返回，不等于屏幕零延迟。

| 场景 | 旧版完整 | 新版首批或缓存 | 新版完整核对 |
| --- | ---: | ---: | ---: |
| 首开 32 项 | 478 ms | 187 ms | 369 ms |
| 进入子目录 | 456 ms | 187 ms | 374 ms |
| 返回上级 | 468 ms | 同步命中（取整 0 ms） | 374 ms |
| 含 20 个软链接 | 936 ms | 189 ms | 661 ms |
| 6 批共 192 项 | 934 ms | 174 ms | 829 ms |

**隔离实测。** 本机真实 ssh2/SFTP 回环，随机 2,097,255 字节，上传和下载各 33 块，两端内容均与原始数据一致。浏览器 900 × 922，20,000 项列表顶部 / 中部 / 末尾分别挂载 17 / 26 / 16 行（含占位）。End 到 `log-19999`，刷新前后滚动位置同为 759,751 px，Home 返回 `log-00000`。返回再前进时缓存预览禁用新建，核对后恢复。选项中心保存自定义下载 6、上传 3、关闭预取后，隔离 SQLite 读回一致。

**回归。** `npm run build:client`、`node test/browser/build.mjs`、`npm run check`、`npm test` 均退出 0；559 项，558 通过、0 失败、1 项 Windows 跳过 POSIX 执行位。覆盖[传输管线](../test/transfer-pipeline.test.js)、[限速与旧库](../test/transfer-performance.test.js)、[流式响应](../test/directory-stream.test.js)、[缓存](../test/directory-cache.test.js)与[虚拟视图](../test/directory-view.test.js)。旅程 39 个分镜在 390、1366、2560 px 宽度下逐一切换通过。未跑全套历史浏览器脚本，未在真实 DSH Desktop 或用户服务器实测。

## 2026-12-29 · Stage 07.4 命令栏补全、编码、鼠标与快捷键

**本批已实现并通过隔离验证。后续文件性能专项见上。** 基线 `980f94f` 为已推送的 07.3；未修改安装中的插件和桌面端配置。

- [命令栏](../src/client/completion.js)只在当前输入框响应 Tab。候选由[补全服务](../src/host/completion.js)读取：路径走 SFTP，命令名在允许 exec 时用固定脚本读取 PATH 与 Bash 内建命令，不拼接用户文本；禁用或探测不可用时查常用 bin 目录。目录优先、隐藏项靠后，最多 2,000 条。草稿或会话变化后丢弃迟到响应。相对路径采用 OSC 7、当前分屏文件面板、SFTP 登录目录的顺序。
- [九种编码](../src/shared/terminal-keys.js)按连接固定；UTF-8 沿用原生路径，其余用 [iconv-lite 流式转换](../src/host/terminal-codec.js)。客户端采用服务器返回的连接快照，包括主机覆盖的 TERM、编码、退格与 Delete。普通/Alt 退格与请求的 PTY 擦除字节一致；Delete 只映射无修饰按键。
- [鼠标与菜单](../src/client/terminal-mouse.js)支持程序接管、Shift 旁路和选区操作。链接只允许 HTTP(S)，文件路径只能复制。传统 X10 报告严格校验六字节并绕过字符转码；SGR 1006 走普通 ASCII 输入队列。
- [快捷键策略](../src/shared/shortcuts.js)与[录制表](../src/client/shortcut-preferences.js)共用校验规则，保存与默认值的差异。窗口键立即应用；复制粘贴、右键动作和链接开关在下个终端应用。SQLite 共 **38 项 / 5 组**，旧布尔右键开关保留原行为，新库默认菜单。校验仍要求完整的历史版本键集；[备份测试](../test/stage07-input-settings.test.js)覆盖重开、旧值迁移与部分缺失拒绝。

### 本批验证（Windows，隔离宿主与临时数据库）

1. `npm run build:client`、`node test/browser/build.mjs`、`npm run check`、`npm test` 均退出 0。519 项中 518 通过、0 失败，跳过 1 项 Windows 不支持的 POSIX 执行位测试。
2. 真实回环 SSH/SFTP：`cat ./` 列出目录、普通及中文文件；含换行的名称显示为 `bad\u000afile` 且禁用。选中后草稿为 `cat ./中文\ name.txt `，Shell 收到 0 字节。回到 Shell 后依次按退格、Alt+退格、Delete、Tab，记录为 `08 1b 08 7f 09`。
3. 全局 UTF-8，测试主机覆盖 GBK。首屏 `d6 d0 ce c4` 显示“中文”，第二分屏发送 `echo 中文` 记录为 `65 63 68 6f 20 d6 d0 ce c4 0d`，首屏草稿保留。
4. 将右键从菜单改成忽略，已有分屏仍有菜单，新分屏不弹出。模拟程序开启 1000 / 1006 后收到 SGR 右键按下与释放，光标变为竖线，Shift+右键恢复本地菜单。
5. 查找录制拒绝 Ctrl+C、对 Ctrl+Shift+C 提示与复制冲突；取消后绑定 Ctrl+Shift+G，当场可打开查找，输入字节不变。粘贴改成 F8，用空剪贴板替身验证已有两路仍响应 Ctrl+Shift+V，新建第三路响应 F8。
6. [开发旅程](shelldock-journey.html#stage-07)第七站 12 帧；07–15 共 36 帧在 2560 / 1366 / 390 px 逐帧检查，切换、状态文字和页面横向布局通过。仍为 139 项原始需求、421 条 AC。

**未验与限制**：非真实 DSH Desktop 验收，未跑存量完整浏览器套件。PTY 单测验证了请求参数，回环服务端未读出 `VERASE`，实际远端 `stty -a` 需补验。尚无可可靠关联焦点 Shell 的 PID → 工作目录查询；OSC 7 缺失时文件面板目录可能与 Shell 不同。真实 Vim / tmux、系统浏览器跳转、macOS Option、输入法候选框及长稳留待专项。

## 2026-12-29 · Stage 07.3 终端排版、独立缩放与配色

**按现行路线实现，浏览器回环通过，真实 Desktop 待验。** 后续 07.4 见上。基础提交 `48ac121` 已包含 07.2 和文件地址栏面包屑默认值；既有完整路径偏好不覆盖。

- [外观面板](../src/client/terminal-preferences.js)仅在本窗口预览显示项，关闭丢弃未提交的更改；保存后同步。按常用候选检测本机等宽字体，不要求系统列出全部字体。默认 13.5 px、自然行高、字重 400、连字关；切换颜色保留各分屏缩放，提交字体改变后复位。
- [显示样式](../src/client/terminal-display.js)统一生成六套配色、16 色样例与终端变量。默认固定 Quiet Harbor Dark，跟随时可分别选浅、深色；编辑非当前外观不切换工作台。标准与亮色 SGR 随主题更新，显式 256 色索引和真彩不改写。
- [只读本机主题接口](../src/host/terminal-themes.js) `GET /terminal-themes` 只扫描当前数据目录的 `themes/`，最多 256 个非隐藏普通文件、每个不超过 64 KiB。不递归，不执行 Ghostty 指令。只返回配色和文件标识，完整格式见[使用说明](../README.md)。文件不可读、缺少色项或删除后回退；再次打开选项可刷新。
- [终端视图](../src/client/terminal-view.js)以网格探针测量字号和行高，向原 PTY 请求尺寸调整。[主屏重排](../src/client/terminal-core.js)不跨硬换行合并；回滚仍以 4,000 行为限，备用屏按应用重绘。字形组合、宽字符、缩放和还原见[网格测试](../test/stage07-grid.test.js)。
- [设置](../src/shared/settings.js)新增 8 键，复用 `terminal.followAppearance`，共 32 项 / 5 组。schema 4 兼容两套完整旧清单：07.2 可缺整组 8 键，更早的版本还缺命令栏与历史入口两键。缺失组内部分键或原必需键仍拒绝；[回归用例](../test/stage07-display-settings.test.js)覆盖重开、校验与旧备份。

**验证记录（Windows，隔离数据库和回环 SSH，不使用真实用户主机）**

1. `npm run build:client`、`node test/browser/build.mjs`、`npm run check`、`npm test` 均退出 0。494 项中 493 通过、0 失败，1 项平台跳过（POSIX 执行位）。
2. 新建文件页显示面包屑，可切回路径输入。两个分屏初始均为 13.5 px，单屏放大后为 13.5 / 14.5 px；预览 17.5 px、1.3 倍行高、600 字重和连字，两屏行高与光标均 26 px，Esc 还原原缩放。字号 59 不可保存。
3. 固定 Deep Ocean，跟随模式下只预览非当前的 Midnight；当前外观选 Paper，再关闭跟随，恢复 Deep Ocean。保存 16 px 后新开第三屏继承。中文与 🙂 各占两列；真彩 `rgb(3, 4, 5)` 在本机示例配色切换时不变，亮色 SGR 随之变化。
4. 三路 Shell 应用明暗与模拟系统明暗切换均同步，未重建连接，远端输入计数 `[0,0,0]`，原输出标记仍在。重新加载后跟随偏好保留，六套内置和一套本机配色均逐项核对。390 px 选项窗无横向溢出。[旅程](shelldock-journey.html#stage-07)第七站 9 帧、07–15 共 33 帧在 2560 / 1366 / 390 px 检查通过。

**边界**：非真实 DSH Desktop 签收。字体建议不是完整系统字体枚举，实际连字取决于字体；不同系统字体与缩放、中文输入法候选框、Vim 等交互程序和持续大输出仍需专项复验。

## 2026-12-29 · Stage 07.2 分屏草稿、命令历史与粘贴保护

**按修订范围实现，隔离回环通过，真实 Desktop 待验。** 后续 [07.3 字体、配色与阅读](stage07-plan.md) 见上。

- [命令栏](../src/client/command-bar.js)把草稿、展开状态和本次敏感标记放在分屏内存中，不写入设置。只有终端写入成功才清除对应版本的草稿；等待期间修改的内容不被旧回执清空。写入成功不等于远端执行成功。
- [输入预览](../src/client/input-review.js)统一处理命令栏粘贴、发送及 Shell 粘贴。多行先预览，默认聚焦取消；命令栏的「放入草稿」不执行。拦截危险控制字符；确认和排队写入前复核会话、主机、分屏、通道、角色和目标提示。
- [历史面板](../src/client/command-history.js)在本机搜索，回车只填入。[历史服务](../src/host/history.js)通过连接识别主机，用 SQLite 按需建表，每台最多 500 条 / 2 MiB，最多收藏 100 条。只记录命令栏发送的合规单行文本；不记录原始按键、多行、前导空白、标为敏感或命中[过滤规则](../src/shared/history.js)的命令。规则无法识别所有私密内容，建议主动关闭记录或标记敏感。清空只影响当前主机本机记录和收藏，不改远端与旧整库备份。
- 远端历史按主机选择启用，仅用 SFTP 读取 `.bash_history`、`.zsh_history` 各末尾最多 128 KiB，每条连接共享一次尝试。只保留连接内缓存，不把远端列表写入库；主动填入并发送的命令按本机规则处理。修改主机地址、端口或账号撤销读取授权。
- [设置](../src/shared/settings.js)由 22 项扩为 24 项，新增两个显示开关，与按主机记录/远端授权分开。旧版 v4 备份允许同时缺这两个新键，使用默认值恢复；仅缺一个或缺其他既有键仍拒绝。

**本轮验证**

1. Windows 下构建客户端与浏览器夹具，`npm run check` 和 `npm test` 退出 0：472 项中 471 通过、0 失败、1 项 Windows 平台跳过（POSIX 执行位）。新增[输入与目标](../test/stage07-command-input.test.js)、[历史存储](../test/stage07-history-store.test.js)、[面板逻辑](../test/stage07-history-ui.test.js)、[设置兼容](../test/stage07-command-settings.test.js)共 19 项。
2. 隔离浏览器、临时库、两个主机条目和三路回环 SSH：切回时左右草稿分别保留；历史选词未写入 Shell，标为敏感或关闭记录的命令未出现。第二主机初始为空。Bash / Zsh 样本从未授权的 0 次读取变为开启后的 2 次，再开面板不增加，重连后共 4 次；敏感样本未展示。
3. 多行放入草稿、取消发送、取消 Shell 粘贴均没有增加远端输入；确认发送只写入一次，末尾已有换行时不追加空命令。最终构建复测 `Shift+Enter` 换行、`Ctrl+Enter` 预览，发送后仍能在多行框继续输入。未使用真实主机或用户数据库，未验证真实 Desktop、macOS 或交互程序兼容性。

## 2026-12-29 · Stage 07.1 终端查找与可靠性复核

**已实现，隔离验证通过；不等于成品桌面签收。**

- [终端查找](../src/client/terminal-search.js)按当前 VT 屏幕行及最多 4,000 行回滚做字面匹配。已冻结的行缓存命中位置，活动行重新匹配；切换备用屏不混入主屏历史。按行查找，不做正则或跨行拼接。查找词只存在分屏内存，不发送到 SSH。
- [浏览器工作台](../src/client/app.js)优先处理当前分屏查找，其次才处理全屏与 Shell 的 `Esc`。进入全屏临时显示全部分屏，退出恢复放大状态，不主动退出宿主原有的系统全屏。
- **切换会话**：点击标签或搜索结果中的会话后，等目标分屏的 Shell 可写再聚焦终端光标，不把输入发给对比终端。重复点击当前标签也能从底部命令框返回；方向键浏览标签时保留标签焦点。
- [恢复复核](release-gates.md)使用同版本临时库。在线恢复确认锁定具体快照和摘要；未登记文件不冒充已登记备份。多目标命令预览出现失效目标时整批停止，最终发送前再次核对选中的会话、分屏、通道和显示身份。

**切换焦点实测**：两台回环测试主机、三路 Shell。第二台输入 `two`，点回第一台后直接输入 `paneB`，三路分别只收到空串、`paneB`、`two`。另验 F6 后重选、左侧搜索结果切换、方向键浏览，以及等待期间主动聚焦搜索框不被打断。

**回环 SSH 实测**：生产客户端 + 隔离插槽宿主 + `ssh2` 测试服务。两个分屏各输出 180 行，分别查 `alpha-[42]`、`BETA`。第一屏显示 `5 / 6` 时追加 128 行，视口首行仍为 `data 104`、命中仍为第 122 行；点新输出提示返回底部。切屏后分别停在 `4 / 6` 和 `5 / 6`。查找、切换、关闭期间两路 Shell 收到的输入字节数均为 0；关闭后再按 `Esc`，只有焦点屏收到 1 字节。另验选区带入、大小写、全词、空白页退出及放大状态还原。

**验证范围**：Windows / Node.js v24.22.3，`npm run build:client`、`npm run check`、`npm test` 成功，453 项中 452 通过、0 失败、1 跳过（Windows 不支持 POSIX 执行位）。[查找回归](../test/stage07-terminal-search.test.js)含容量淘汰、ANSI、宽字符和重放；[发送回归](../test/stage07-targets.test.js)和[会话回归](../test/stage06-sessions.test.js)覆盖焦点变化与全屏所有权。双页面仅验证应用内全屏，浏览器未进入系统全屏。未运行完整浏览器套件、真实 DSH Desktop 双窗口、Vim 或 8 小时长稳。

## 2026-12-29 · Stage 06 我的驾驶舱与下一步

**Quiet Harbor 2.0 已落地，Stage 06 原始 13 项 / 39 条 AC 未全部签收。** 以 `3c0960e` 为准，见[逐项状态与差异](stage06-status.md)和[开发旅程第六站](shelldock-journey.html#stage-06)。[分批交付记录](stage06-plan.md)中的五落位、四预设是历史方案。

- **工作台**：[欢迎页](images/quiet-welcome.png)提供最近连接和导入入口；[工作台](images/quiet-workbench.png)按可用宽度切换并排、按需展开、抽屉和单栏。`Ctrl/Cmd+Shift+K` 打开[命令面板](../src/client/palette.js)，可找服务器、会话和操作，不搜索终端输出。
- **会话**：可临时改名、汇总确认关闭全部、向右或向下拆分独立 Shell。文件目录与命令目标跟随焦点分屏；“全部会话”先预览、勾选并确认，每个选中会话只发送一次。
- **显示与存档**：界面语言和明暗外观可固定或跟随系统，终端配色单独选择是否跟随。仅打开或恢复 schema 4，不迁移旧测试库；恢复默认布局不会恢复旧预设。

## 2026-12-29 · Stage 07–15 产品路线修订

[路线图与编号去向](roadmap.md) · [交互预演](shelldock-journey.html#stage-07) · [发布门槛](release-gates.md)

- **07–10 / V1.0**：先复核备份恢复、命令目标和终端稳定性。[07.1](stage07-plan.md) 新增 `TERM-02`，补齐 `SES-12.AC2` 的查找计数；复核 `TERM-03` 的 Esc 分流与布局恢复。接续服务器管理、文件与命令联动、只读诊断。
- **11–13 / V1.5**：AI 协作从选区预览和明确确认开始，先验证宿主接口。高级连接与隧道独立管理；工作空间保存布局和入口，不保存远端进程。
- **14–15 / V2.0**：先做可验证的迁移，再评估自动同步和个性化。现有恢复风险不能等到第十四站才处理。产品版本是目标，不是 Quiet Harbor 界面版本或插件包版本。

[文件查看与编辑](shelldock-journey.html#stage-09)分开规划。只读查看不登记编辑会话、不启动保存监听，也不提交远端写入；切换到编辑须显式操作并重新检查资格，使用宿主电脑的外部编辑器。明确取消内置编辑器，原始 `EDIT-*` 只保留追溯，不能用 `EXT-01` 或 `LINK-*` 抵扣。新增范围不回填原始 421 条。

路线修订时（07.1 开发前）在 Windows、Node.js v24.22.3 运行 `npm run check` 和 `npm test`，均退出 0：434 项中 433 通过、0 失败、1 跳过（POSIX 执行位）。未重跑插件浏览器套件或做新版 DSH Desktop 签收。

## 2026-12-28 · 三项修复复验

使用构建后的客户端、独立浏览器任务空间、真实回环 SSH、内存 SFTP 测试数据和临时 SQLite。外部程序启动使用测试替身，修改的是真实受管副本。未连接用户服务器，不作为全量 Desktop 签收。

| 场景 | 复验结果 |
| --- | --- |
| 普通文件 F2 改名 | 刷新并在“传输”和“文件”之间切换，列表保留新文件，目录树中没有同名节点。[工作台](images/workbench.png) |
| Windows 私有目录 | 带低完整性标签 `Mandatory Label\Low Mandatory Level:(I)(OI)(CI)(NW)`、仅一条本人授权的工作副本成功打开并进入监看。额外授权、继承和权限不足的单测仍被拒绝。 |
| 冲突处理 | [查看差异](images/conflict.png)的四个按钮在 1024×720 和 390×540 均完整可见且中心命中。1024×720 下实点取消、另存、进入覆盖确认后按 Esc、确认重载，本地与远端最终同为 v1.5，未增加远端写请求。 |

`npm run build:client`、`npm run check`、`npm test` 通过：399 项，398 通过，Windows 下跳过 POSIX 执行位实测 1 项。本次按上述场景使用 Ego 复验，未重跑全部浏览器脚本。

## 历史交付范围

为 DeepSeek Harness（DSH）打造的 SSH 工作台插件。

> **历史快照（截至 2026-12-28）：Stage 01–03 已按约定范围完成，合计 81/81；Stage 04.1–04.6 已交付，FILE-01、FILE-02、FILE-06、FILE-08、FILE-14、FILE-12、FILE-13、FILE-18 各 3/3 原始 AC，Stage 04 修订范围累计 24/30；04.7 外置编辑器打开与自动回传已按 [EXT-01 新验收](stage04.7-acceptance.md)（AC1–AC6）交付并隔离验证，EXT 6/6 独立计数。** **2026-12-27 启动 Stage 05：LINK-01 按[用户修订口径](stage05-plan.md)完成源码、自动化与隔离真实 Chrome 验证，LINK-01R 独立验收 6/6（不要求编辑器预设或自动发现，Windows 留空仍为 `notepad.exe`，设置旁可浏览宿主电脑的 `.exe`、保留手填与恢复默认，保存后对下一次打开生效且不切换已开会话）。2026-12-28 LINK-02 按原始验收交付私有受管工作区和持久映射，原始 3/3 通过（自动化）；[LINK-03](stage05-link03-acceptance.md) 交付保存监听、合并回传与缺失保护，原始 3/3 通过（自动化）。[LINK-04](stage05-link04-acceptance.md) 交付版本核对、三路冲突处理与备份，原始 3/3 通过（自动化）。[LINK-05](stage05-link05-acceptance.md) 交付断线后保留修改、重连核对和安全重试，原始 3/3 通过（自动化）。[LINK-06](stage05-link06-acceptance.md) 交付安全写入、属性保持与前版备份；[LINK-07](stage05-link07-acceptance.md) 交付同步详情、关闭保留与崩溃恢复，均为原始 3/3（自动化）。Stage 05 修订范围已交付，原始 18/21，LINK-01R 独立 6/6，不计入全仓成品签收。** Stage 01 为 24/24（含用户补验），Stage 02 为 39/39，[Stage 03 · 走进终端](stage03-status.md) 为 18/18（源码与隔离验证），[Stage 04.1–04.6 · SFTP 文件管理、下载与传输队列](stage04-status.md) 已交付八项各 3/3 原始 AC（以 Stage 04 修订范围的 30 条为分母累计 24/30；按分批口径完成源码、自动化与联合隔离真实 Chrome 专项验收，非全仓 421 条成品签收）。04.4 交付冲突确认、失败重试重检、64 KiB 流式传输内核与并发设置；04.5 交付单文件/文件夹上传完整交互、进度、取消与失败现场。04.6 已交付流式下载完整形态、完成项本机打开/定位、队列取消及断线后同标签重连重试；队列“持久”仅指当前服务进程内跨工具页隐藏/重挂载保留，不是跨插件/宿主重启的磁盘恢复，不新增并行分片或断点续传。04.7 交付外部编辑器打开的临时副本与保存后自动回传：单文件右键入口与拒绝原因、`shelldock-editor-` 私有临时副本（≤2 MiB、合法 UTF-8、无 NUL）、`editor.program`/`editor.arguments` 的 argv 无 shell detached 启动、sha256 稳定保存与监视的限界读取、回传前实时基线比对、经 64 KiB 流式内核写隐藏临时部件并以备份→核验→发布→事务恢复覆盖原路径、冲突处理（已由 LINK-04 扩展）、失败重试重检、待恢复残留只清理不重传、结束时清理失败不复活回传态、断线说明与同标签重连重绑定、编辑器成功启动后仅交还该进程持有副本的清理如实报告；**不交付内置编辑器**，原 EDIT-01/EDIT-07 六条继续挂起，EXT 6 条不计入 Stage 04 的 30 条分母。Stage 04.0 外置编辑器技术探针已执行（探针不计 AC）：安装版 Electron 同运行时的离线探针经真实回环 SFTP 验证配置外部程序路径的临时副本、保存检测与原路径回传；默认记事本只确认启动/打开副本，本次 CUA 访问审批超时未完成其桌面保存回传实测，详见[04.0 探针记录](stage04-status.md#040--外置编辑器技术探针不计-ac2026-12-25)。修复轮补齐了右键入口与状态、确认框键盘与坐标、上传前校验等客户端问题，以及覆盖/回滚响应丢失恢复、元数据保留、写前私目录 ACL 与恢复限界读取等宿主问题；原始 82 条中 SET-05/3 按约定不交付；全套历史 Chrome 套件未在本批重跑，本专项计数不是全量结果。最新验证结果见[运行验证](#运行验证)。
>
> **Tideglass 界面整改。** [polish.css](../src/client/polish.css) 通过 [ext.js](../src/client/ext.js) 接入构建，保留原控件、键盘、焦点、拖拽与业务行为：墨海/薄荷/琥珀的统一视觉、玻璃内高光、三色监控、两行主机卡、有层次的终端与工具页、克制的入场/状态动效及减少动效旁路。修复两处真实布局错误：设置弹窗的 `nav`/`main`/`footer` 错误嵌套导致内容列被压窄；连接管理器的文件夹行错误拼接了渲染对象，显示 `[object Object]生产环境`，同时把名称也设为 `aria-hidden`。现显示「▸ 生产环境」，只有折叠符号隐藏于辅助技术，并已加入真实 Chrome 回归。最终截图均为隔离数据演示，不是用户真实桌面截屏。
>
> **恢复演练与边界。** 本轮用生产 SQLite 存储/API 代码在隔离副本上实际执行 **8 组恢复演练、68/68 断言通过**；真实数据库/WAL/SHM 与两份既有备份的 SHA/大小/mtime 前后未变，未在用户数据上执行恢复、未触碰其真实凭据或登录真实 SSH。演练证明正常恢复与错误拒绝，也暴露了重要风险：latest 损坏时可能静默回退旧备份且 `warnings: []`；旧恢复后若先创建新备份会遮蔽原最新备份；重复备份及未登记孤儿不纳入整体校验。详见[验收记录第九轮](product-acceptance-2026-12-24.md#第九轮--tideglass-视觉整改无障碍修复与恢复演练2026-12-25)和 [恢复原报告](evidence/restore-drill/report.md)（后者为本地临时证据；关键结论已记入验收记录）。**未修复这些恢复策略风险、未在真实 UI 点击恢复、未做真实物理断电/满盘，不能宣称恢复功能全签收。**
>
> **SET-05/1 按约定通过。** 用户在真实 DSH Desktop 中确认：完全退出 DSH 后 SSH 连接断开；点击右上角 X 最小化到托盘后 SSH 连接保持。未逐项验证原生退出提示矩阵，也不代表最终构建已完整复验。**421 条 AC 全量成品签收仍为 0/421。** 详见[人工补验](product-acceptance-2026-12-24.md#desktop-check)、[Stage 01 状态](stage01-status.md)、[Stage 02 状态](stage02-status.md)及[开发旅程](shelldock-journey.html)。
>
> **Stage 04 范围修订与分批计划。** 用户确认把 FILE-02（排序与筛选）正式纳入 Stage 04，阶段范围变为 10 项 / 30 条原 AC（全仓 139 项 / 421 条基线不变）；并发改为最多 4、可选 1/2/3/4、默认 2；上传底层全部改为流式/分块；远程编辑改用用户的外部编辑器，流程为「打开临时副本，保存后自动回传」，默认记事本、可换其它程序。原 EDIT-01 / EDIT-07 的 6 条内置编辑器 AC **挂起，不计通过**，外置流程另立验收。详见[Stage 04 计划与范围修订](stage04-plan.md)：04.0 技术探针（04.7 前置）→ 04.1 文件浏览 → 04.2 排序筛选 → 04.3 新建/改名/删除 → 04.4 冲突与新传输内核 → 04.5 上传 → 04.6 下载与队列 → 04.7 外置编辑器回传。

## 已实现并验证的能力

| 范围 | 仓库实现与证据 |
| --- | --- |
| 目录与凭据 | [connections.js](../src/host/connections.js)、[credentials.js](../src/host/credentials.js)：主机/文件夹 CRUD、最近记录、搜索、跳板引用、CSV/TSV/TXT/JSON 导入；凭据经 DSH 凭据服务，不降级写明文；并发由 SQLite 租约与修订号保护。 |
| SSH 与代理 | ssh2 真实握手，密码/私钥、TOFU 首次确认与变化拒绝、逐跳跳板；独立免认证 HTTP CONNECT / SOCKS5 代理。 |
| 工作台与设置 | [client.js](../client.js)（由 [ext.js](../src/client/ext.js) 与 [app.js](../src/client/app.js) 构建）：DSH 侧栏与独立主区、顶部会话、服务器导航、五项工具与底部监控、可拖动或用键盘调节的分隔条、[**45 项 / 5 组设置**](../src/shared/settings.js)分组保存（每项都有消费方与即时、下一连接/终端/传输或下次打开文件生效的时点）、布局/偏好 SQLite 恢复、保存失败保留草稿与旧值、冷启动坏值逐键回退并显示全部恢复警告、后台新标签与关闭确认。每窗口标签/活动会话经同页重挂载保留，切回聊天不丢；跨浏览器窗口计数隔离、选中强调与焦点分离。管理器自动关闭将焦点严格归还原触发按钮。支持会话内分屏和跨会话对比。只持久化服务器栏宽度、工具宽度、终端高度、当前工具及两侧显隐。无效旧布局重置为默认值，不转换旧槽位。 |
| 键盘与可访问性 | 页头提供 `命令面板`、`选项中心` 与 `更多操作`；帮助和存储管理收在更多菜单内；选项/存储管理弹窗拦截焦点、Esc 关闭并归还焦点；状态点具可访问名称；深/浅色焦点环与字段对比度在隔离 Chrome 实测达标。终端内普通 `Tab` 仍发补全给 Shell，`F6` 只离开键盘捕获并聚焦命令输入框，不发送输入。 |
| 会话标签 | 无活动会话时可返回欢迎页，空白标签不计入会话数。支持拖动排序、临时重命名、复制、断开、重连和关闭。断开后末屏只读，重连保留名称、分屏布局与主屏历史，但建立新 Shell，不迁移备用屏。分屏 × 只关该屏，标签 × 关闭整个会话，多分屏时先确认。[SSH 保活](../src/host/keepalive.js) 逐跳独立，默认 30 秒，可设 0–3600 秒（0 关闭），连续三轮超时主动断开。 |
| 交互终端 | [terminal.js](../src/host/terminal.js)、[terminal-view.js](../src/client/terminal-view.js)、[terminal-core.js](../src/client/terminal-core.js)：真实 SSH PTY、输入/输出流、自适应尺寸、滚动、ANSI 颜色与控制序列、命令栏；编码和退格、Delete 映射在新连接生效，光标形状、右键操作和复制粘贴键在新终端生效，当前终端不重建；在连接关闭时回收。 |
| 远端文件管理（04.1–04.7） | [file-browser.js](../src/client/file-browser.js)、[upload-source.js](../src/client/upload-source.js)、[file-browser.css](../src/client/file-browser.css)、[transfer-dialog.js](../src/client/transfer-dialog.js)、[api-remote.js](../src/host/api-remote.js)：按会话隔离的双栏 SFTP 浏览与地址栏、五列排序、中文/英文类型标签、当前目录非递归筛选；表/空目录/目录树右键新建文件与文件夹、F2 或菜单重命名，以及确认后普通 SFTP 递归删除、进度、取消未发请求与部分失败通知。目录链接只删链接自身；删除调度每连接最多 16 个活动请求。04.4 增加上传前逐项冲突说明、覆盖/跳过/取消决策及失败重试的实时重检。04.5 接入原生文件选择、拖放、剪贴板与只读目录句柄递归上传，保留显式空目录及所选相对范围，展示私有暂存/原始分块/已接受任务进度，支持协作取消、部分失败明细与不误报的终态提示；文件夹句柄不可用时回退到 `webkitdirectory` 枚举。04.6 接入标准下载、每次询问/另选本机目录、右键另存、逐项覆盖/跳过、真实目录树与空目录下载；进度/速度/ETA、取消终态、断线禁止原因与同标签重连重试回到全局传输页，完成下载可按任务 ID 打开或在文件夹中定位，打开失败保留可见错误及定位退路。隐藏工具页保留同一任务状态，不等于跨进程恢复。04.7 增加单个远端文件的右键「用外部编辑器打开」、外部编辑中的文件表状态标记与会话操作区（覆盖远端/重新载入并确认、重试、结束编辑、再次清理）。详见 [04.1–04.7 证据与边界](stage04-status.md)。 |
| 外置编辑器（04.7 · EXT-01） | [external-editor.js](../src/host/external-editor.js)（复用 [external-editor-probe.js](../src/host/external-editor-probe.js) 的副本/启动/指纹/保存检测/清理原语与 [transfer-kernel.js](../src/host/transfer-kernel.js) 的 64 KiB 流式内核）、[api-remote.js](../src/host/api-remote.js) 的 `POST /editor/open`、`GET /editor/list`、`POST /editor/action`、[file-browser.js](../src/client/file-browser.js) 的入口/状态面板/确认框：经当前会话 SFTP 读入 `shelldock-editor-` 私有临时目录同名副本（≤2 MiB、合法 UTF-8、无 NUL），按 `editor.program`/`editor.arguments` 以 argv 列表、无 shell、detached 启动（留空＝Windows `notepad.exe` / macOS `open` / Linux `xdg-open`，模板不含 `{file}` 时把副本路径追加到末尾）；同连接归属（同标签）同远端路径复用现有会话，不二次启动；文件夹/多选/软链接与非普通文件在入口拒绝并说明原因。保存检测已由 LINK-03 的父目录监听、指纹复核和可配置防抖取代，回传前实时读取远端与基线比对，一致才写隐藏临时部件并发布覆盖原路径，成功后更新基线与时间并继续观察；仅 mtime 变化不触发。远端已变或已删进入冲突：不覆盖远端、不删本地副本，现按 LINK-04 先预览，再选择覆盖、重载或另存。回传失败具名 state，保留副本与会话，可能遗留的远端临时件须对账清理；重试前重新比对（已变转冲突）；断线时说明原因并禁用重试，同标签重连后按连接归属重绑定。结束编辑清理临时目录并如实报告 `removed` 或占用等原因，「再次清理」可重试；主窗隐藏、切换工具页或页面重挂载都不结束会话与外部编辑器进程。仅本次浏览目录期间新确认的回传会让对应文件的修改时间变色；手动刷新、切换目录或重新进入文件页即恢复原色。文件页保留等待保存、回传中、冲突、失败和待清理等提示；在「传输 → 外部编辑 · 当前连接」查看现有会话的最近同步记录、结束编辑、管理副本和备份。**不交付**内置编辑器、多标签、ShellDock 自己的未保存三选提示；隔离验证用 Node 脚本充当外部编辑器，未做真实记事本窗口的人工编辑保存，也未做最终 DSH Desktop 人工签收。 |
| 外置编辑器设置（Stage 05 · LINK-01 修订口径） | [local-files.js](../src/host/local-files.js) 新增 `isLocalProgram` / `listLocalPrograms`，[api.js](../src/host/api.js) 提供已认证 `GET /local-programs`：只列宿主目录与 Windows 普通 `.exe`（后缀不区分大小写）元数据，不读取/上传文件正文，不合格普通文件明确拒绝；不验证可执行文件格式或签名。[app.js](../src/client/app.js) 的“外部编辑器程序”行保留手填，并加“浏览…”“恢复默认”：“浏览…”打开[宿主程序选择器](../src/client/program-picker.js)，通过 `GET /local-program-locations` 独立加载盘符和常用位置。Windows 可从地址栏左侧下拉框切盘、点快捷盘符，或输入 `D:` 回车到根目录。即使旧宿主未提供盘符接口或只识别到一个盘，仍可手动选择其他盘符，未确认的盘符单独标注，访问成功后纳入本次浏览记录。支持刷新位置、前进/后退/上一级、按名称筛选当前列表、粘贴带双引号的 Windows 程序路径。路径错误时保留上一目录。选择只改草稿，恢复默认只清程序并保留 `editor.arguments`；保存后写入 SQLite 对下一次打开生效，不重启已开会话，Esc 只关选择器并归还焦点，包含 520px 窄屏适配。[external-editor.js](../src/host/external-editor.js) 将找不到程序、无权限/策略、不是程序、启动确认超时及未知启动错误映射为指回浏览/恢复默认的可理解提示，不泄露原始错误；失败仍清理临时目录、不建会话。设置说明、右键标题、打开/复用提示与会话面板均说明程序在运行 DSH 的宿主电脑而非浏览器设备，启动成功只表示交付副本并开始监看，不保证回传；未同步副本保留。**范围修订：**不实现预设、自动发现或平台禁用说明，不把原 LINK-01 预设条款记为通过；真实记事本人工保存与最终 DSH Desktop 签收未做。证据与边界见 [Stage 05 状态](stage05-status.md)。 |
| 受管工作副本与映射（Stage 05 · LINK-02） | [managed-workspace.js](../src/host/managed-workspace.js)、[storage.js](../src/host/storage.js)、[external-editor.js](../src/host/external-editor.js)、[api.js](../src/host/api.js)：默认在应用数据 `store.dir/workspaces` 保存受管副本；根带所有权标记并仅当前宿主用户可访问。以已保存连接内部 UUID 与规范化远端绝对路径确定性映射到独立槽，保存原路径、类型、符号链接原目标与解析目标；拒绝 `..`、盘符/UNC、NUL 与超长远端路径，Windows 保留名等不可表示本地基名采用确定性哈希名。新副本独占创建并校验，预置同名文件、指向外部的链接/联接点、外来槽或损坏/错误所有权不覆盖；校验上传或重新载入后更新 SQLite 基线，明确清除后仅标副本移除、保留映射；启动失败不删除已有脏副本，重开按 LINK-07 核对。 见 [LINK-02 验收](stage05-link02-acceptance.md)。 |
| 保存即回传（Stage 05 · LINK-03） | [监听器](../src/host/local-save-watcher.js)只检查已交接副本，兼容直接写入和临时文件改名。设置 → 传输 → 自动回传防抖（`editor.debounceMs`，默认 500 毫秒，范围 100–5000），对新映射生效。多标签共享同一映射的上传队列；若上传时再次保存，完成后只核对最新版本。提示“本地缺失”时请将文件保存回原位置，不会自动删除远端。见 [LINK-03 验收](stage05-link03-acceptance.md)。 |
| 冲突处理（Stage 05 · LINK-04） | 当远端内容变化、删除或链接改指时暂停回传。用「查看差异 / 处理冲突」比较双方与上次基线，确认覆盖前备份当前远端，重载前备份已保存的本地文件，另存副本不改远端或基线。请在重载后刷新外部编辑器，未落盘缓冲不在备份内。「定位备份」可在宿主电脑找到最近一份，独立文件保存在私有工作区 `conflicts/`，结束编辑不删除。见 [LINK-04 验收](stage05-link04-acceptance.md)。 |
| 断线与重试（Stage 05 · LINK-05） | 正在监看的文件断网后可继续保存。重连同一已保存连接，先核对远端：已收到就不再传，仍是旧版只补传最后一次保存，出现其他版本则暂停并提示冲突。只读或认证失败需处理后手动重试。结束未同步的编辑会保留受管副本和待上传记录；重开按内容核对，不恢复编辑器未保存的缓冲。见 [LINK-05 验收](stage05-link05-acceptance.md)。 |
| 安全回传与前版（Stage 05 · LINK-06） | 替换前将远端原件分块存入宿主私有 SQLite，校验完整 SHA-256。选择「另存远端前版」可取回独立文件，不覆盖受管副本或服务器。未确认的备份受保护，同步成功且无待办后保留最近一版。若检测到禁止入库的凭据或备份失败，会停止写入。见 [LINK-06 验收](stage05-link06-acceptance.md)。 |
| 同步详情与恢复（Stage 05 · LINK-07） | 查看连接、路径、代次及两侧摘要。「结束监视」保留受管副本，不关闭外部程序。异常退出后重开同一连接和文件，已收到就不重传，仍是旧版则恢复可重试的保存，有分歧先比较。「清除本地副本」只删登记文件及可回收备份；未同步还须确认放弃。见 [LINK-07 验收](stage05-link07-acceptance.md)。 |
| SFTP 与传输 | [transfers.js](../src/host/transfers.js)、[transfer-kernel.js](../src/host/transfer-kernel.js)、[tools.js](../src/client/tools.js)：上传与下载执行改为统一 64 KiB 流式分块内核，临时部件完成后发布，不再调用 `fastPut` / `fastGet`；旧 HTTP 适配只转到同一内核。覆盖替换同类同名文件，跳过保留旧文件，同名目录合并且保留目标专有内容，类型不符明确失败不替换；失败重试重新预检当前目标。队列可选 1/2/3/4 个并发、默认 2，保存即时生效，限制的是独立任务；单个任务内部的并发与分块策略见 [SFTP 性能专项](#sftp-performance)。工具页保留队列读取、取消、带冲突重检的重试、跳过/失败计数及完成下载的保存入口；关闭确认会统计并停止目标会话的排队/运行传输，不影响其它会话。04.5 已将完整上传交互接入该内核：上传选择取消零传输，分块写入隐藏临时件并在关闭/发布前检查协作取消，取消不会误发布目标；权限拒绝等失败逐项展示，提交结果未知不冒充成功。04.6 已在同一内核交付下载完整形态与传输队列收口：新增默认目录/每次询问两项设置（04.7 又加入 `editor.program`、`editor.arguments`，LINK-03 加入 `editor.debounceMs`），保存位置在确认前不创建；私有暂存与发布边界同样保护本机目标，取消排队项不启动、取消活动下载不发布，失败/取消项在同标签重连后重试并重新预检。04.7 的外部编辑器回传复用同一内核：先把本地副本按 64 KiB 分块写入远端私有临时部件，再发布覆盖原路径，尽可能保留 mode 与属主，不新增并行分片或断点续传。工具页保留状态、进度与速度/ETA 跨隐藏恢复，不宣称跨重启磁盘恢复。 |
| 监控与诊断 | [monitor.js](../src/host/monitor.js)、[monitor-view.js](../src/client/monitor-view.js)、[api-remote.js](../src/host/api-remote.js)：**新建与导入连接的 exec 默认开启**，已存连接缺少有效授权时关闭。可在「连接编辑器 → exec 通道」按主机关闭，新建连接或重连生效。关闭不影响终端、SFTP 和保活。启用后提供真实 Linux /proc 采集的 CPU、内存、网络；远端进程、连接与快捷命令；非 Linux/不可用有降级提示。 |
| 存储管理 | [storage.js](../src/host/storage.js)、storage-secrets/sync-crypto、[api-storage.js](../src/host/api-storage.js)、[storage-view.js](../src/client/storage-view.js)：SQLite WAL/FULL、单一 schema 4（只接受同版本存档及备份）、VACUUM INTO 备份/校验/恢复、配额查询/设置与淘汰、秘密扫描/审计导出、整体密文信封。页头「更多操作 → 存储管理」打开独立对话框，不增加工具页；真实浏览器已验证键盘进入/退出；在重启后的真实 desktop 中由界面实际创建备份、校验所选备份且整体完整性通过（blobs 3 / backups 1）；恢复、真实长时间配额压力与掉电仍不宣称全签收。 |

**尚未交付的边界**：跨窗口迁移尚未交付。隧道页仍为占位；托管密钥库、代理认证、应用级托盘与退出编排不在当前交付范围（SET-05/3 明确不交付）。存储同步仅提供单次加密工具，未交付解密应用或网络同步流程。

### 外置编辑的覆盖边界

**格式变化不自动回传。** 遇到 BOM 增删、换行格式转换或尾换行变化，先打开「查看差异 / 处理冲突」。详情见 [09.4](#editor-safety)。

普通入口不跟随符号链接。仅明确选择「编辑链接目标」后才写入核对过的目标，链接本身不替换；不能确认目标时请先另存。仅修改时间不产生内容冲突，大小与时间均未变也会流式核对 SHA-256。再次确认前如果任一版本改变，请重新比较。

**受管回传默认要求安全替换。** 同目录临时文件完整写入、关闭、回读后，核对属主、属组及权限（含 setuid、setgid、sticky），再用 `posix-rename@openssh.com` 替换。属性无法保持、链接改指或空间不足就停止。仅当扩展不可用且已有备份时，才可明确确认本次非原子回传；原文件名可能短暂不可用，中断时可能需要手动恢复。请按提示核对残留名。

**SFTP 没有通用比较并交换（CAS）。** 最终核验与改名之间仍有并发写入窗口。替换会改变文件身份，不能保证硬链接关系、ACL、SELinux 标签或其他扩展属性（xattrs）保留。不要用它替代协作锁或独立备份。

## DSH 版本兼容性

ShellDock 保留 DSH `0.3.0-rc.4` 起的 0.3.x 支持，并接受 `0.4.0-rc.1` 起的 0.4.x；不自动放行 0.5.x。按 DSH 运行时版本判断，不按 Desktop 安装目录名判断。

`node --test test/dsh-compatibility.test.js` 检查插件清单、锁文件和版本边界。版本检查通过不等同于在该版本完成 Desktop 功能验收。

已用 `0.3.0-rc.5` 和 `0.4.0-rc.1` 的官方版本检查器核验声明，并用 `0.4.0-rc.1` 的 `SlotCore` 隔离验证侧栏和主面板的注册与卸载，未在新版 Desktop 上做端到端验收。

## 运行验证

```bash
npm ci
npm run build:client      # 重建客户端后再验证
npm run check             # 源码、构建产物与回归脚本语法检查
node --test test/external-editor-probe.test.js # 04.0 离线探针 5 项：参数与副本安全、保存检测/取消、配置程序/故障及真实回环端到端
npm test                  # DSH 版本边界/后端/HTTP/SSE/真实 SSH/终端/SFTP流式内核与冲突/上传/下载/队列/本机打开命令/外置编辑器探针与服务/LINK-01 盘符与目录导航、宿主程序列表与启动错误/LINK-02 受管工作区隔离、映射持久化与默认生产接入/LINK-03 保存监听与合并回传/LINK-04 冲突预览、备份与版本复核/LINK-05 离线合并、回执对账与重试/LINK-06 原子替换、降级及备份/LINK-07 强退对账与清除/HTTP 路由/恢复与监视回归(04.7)/监控/存储管理与恢复故障注入
node test/browser/verify-stage05-link01.mjs # LINK-01 修订口径：隔离真实 Chrome + 生产 API/SQLite，宿主浏览/草稿与恢复默认/无效路径拒绝与重选/保存重开/Esc 焦点/520×760 布局通过
node test/browser/verify-stage01-settings.mjs # Stage 01 SET-01/1、SET-01/2 设置基线与 SQLite 回归通过（真实 Chrome、生产服务）
node test/browser/verify-stage06-workbench.mjs # Quiet Harbor 响应式布局、收起与放大
node test/browser/verify-stage06-sessions.mjs  # 会话、分屏、重连与显示偏好
node test/browser/verify-stage04-file-browser.mjs # 历史 04.1–04.7 联合专项隔离真实 Chrome：353 项检查通过；LINK-04/05 更新脚本后未重跑（含本轮 3 项 LINK-01 作用域/入口/提示断言；外部编辑器等用受控夹具与脚本）
npm run test:browser      # 全量浏览器命令；第九轮历史结果 254 PASS / 4 SKIP，不是本轮专项计数
```

### 第九轮 Tideglass 与恢复演练证据

- **视觉与可访问性。** [verify-tideglass-visual.mjs](../test/browser/verify-tideglass-visual.mjs) 最终 **63 断言通过**：视觉 token 与动效、10 档宽度（含 390/320）、正常/产品减少动效/OS reduced-motion、设置弹窗桌面/移动语义与键盘、管理器文件夹名称与辅助技术名称。全量仍有 4 条不计通过：旧关闭套件 3 条宿主生命周期/旧夹具限制及 scope 的 1 条宿主生命周期或原生提示。
- **最终截图（隔离真实 API/SQLite + 虚构主机，非真实桌面）。** [未连接工作台](evidence/tideglass/after-01-empty.png) · [工作台](evidence/tideglass/after-02-workbench.png) · [存储管理](evidence/tideglass/after-03-storage.png) · [设置](evidence/tideglass/after-04-settings.png) · [连接管理器](evidence/tideglass/after-05-manager.png) · [紧凑窗口](evidence/tideglass/after-06-compact.png) · [宿主侧栏挤压示例](evidence/tideglass/after-07-mobile.png)。最后一张仅记录受限宽度；响应式结论以隐藏模拟侧栏的 solo 390/480 测试为准。全部为真实系统 Chrome 渲染，不是概念预演。
- **恢复演练证据。** [独立恢复报告](evidence/restore-drill/report.md)、[演练摘要](evidence/restore-drill/drill-summary.json)、[68 条断言原始结果](evidence/restore-drill/assertions.json)。真实 SQLite/WAL/SHM 与备份只读复制，生产存储/API 在隔离目录和临时端口执行；报告包含正常按新/旧 ID 恢复语义、七种非法请求拒绝、损坏候选/锁/after-swap 回滚，以及三项重要风险。此证据不是对真实用户的数据库做恢复，也不是恢复功能全签收。
- **历史真实宿主证据保留。** 安装版 DSH 0.3.0-rc.5 二进制 + 隔离 profile 的真实上传/下载等实测见[连接后截图](evidence/real-dsh-connected.png)、[终端](evidence/real-dsh-terminal-input.png)、[进程](evidence/real-dsh-processes.png)；用户保存并重启后真实 desktop 当时加载的第四轮核心见 [desktop 验收记录](product-acceptance-2026-12-24.md)。第五至九轮的 Chrome 自动化与后续两项关闭行为补验分别记录，未对最终桌面进行完整人工复验。
- **既有 Stage 01/02 回归继续保留。** 第八轮设置套件 21 PASS、关闭/取消/自动选中/焦点套件 16 PASS / 1 SKIP、可访问性 9/9 组及多窗口/关闭/扩展等均在全量回归中；[全量设计说明、逐条 AC 与历史边界](product-acceptance-2026-12-24.md)未用视觉改版替换或放宽。
## 需求基线

[需求说明与范围](requirements/README.md) · [功能清单](requirements/feature-inventory.md) · [交互规范](requirements/interactions.md) · [验收标准](requirements/acceptance.md) · [结构化需求目录](requirements/catalog.json)（v0.2，139 项 / 421 条 AC）· [开发旅程与交付状态](shelldock-journey.html)（离线单文件；动效区为概念预演，状态徽标来自静态交付快照）。

长驻边界：原始凭据留在 DSH 凭据服务；ShellDock 自有结构化数据进私有 SQLite。工作副本、远端文件、导入源等普通文件与同步密文信封属于存储边界；TOFU 当前存于 ShellDock SQLite，不是 OpenSSH 文件接入。
