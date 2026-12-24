# ShellDock 真实 DSH 成品验收记录 · 2026-12-24

> 结论先行：**核心纵向链路已用真实安装 DSH 二进制在隔离 profile 中跑通；用户保存并完全重启后，真实 desktop profile 当时加载的修订（第四轮核心构建）也在真实 desktop 窗口完成核心复验并留图；第九轮（Tideglass 视觉/无障碍整改 + 隔离恢复演练）写于此后，自动化和真实 Chrome 回归通过，最终安装链接和构建 SHA 已核对，但未在真实 desktop 窗口再次人工复验。** 按用户最终确认，仍只维护 Stage 01/02 原 AC：Stage 01 **23/25 自动化/隔离通过、1 条部分（SET-05/1 宿主原生主窗/菜单退出矩阵）、1 条范围外不交付（SET-05/3）**；Stage 02 原 **13 项 / 39 条 AC 自动化/隔离通过**。最终 `npm run check` exit 0、Node **171/171**、真实 Chrome **254 PASS / 4 SKIP（exit 0）**（最终构建全量）。**421 条 AC 全量成品签收仍为 0/421**；恢复演练 68/68 独立断言通过不等于用户真实库恢复或恢复安全全签收；本记录区分自动化、隔离宿主成品、历史真实 desktop 核心与未签收边界，不把夹具行为说成真实公网或系统生命周期。

## 验收环境

- 实现工作区：D:\Projects\dsh-shelldock（未提交）。
- DSH 可执行文件：D:\Program Files\DeepSeek Harness\DeepSeek Harness.exe，以 ELECTRON_RUN_AS_NODE=1 运行安装包内 app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js；启动版本 0.3.0-rc.5。
- 隔离 DSH_HOME：D:\Projects\dsh-shelldock\.tmp-dsh-home；独立 profile e2e；插件以 link 指向工作区安装；使用临时回环端口和临时 token。
- 正确启动形态：`bin.js --profile e2e --no-open --host 127.0.0.1 --port 0`。不能用 --from-default-profile 覆盖已装插件 profile（会导致插件从隔离 profile 消失）。
- 用户 desktop profile 已通过 plugin_manager 安装工作区链接（engines ^0.3.0-rc.4）。第四轮隔离验收期间未重启桌面；随后由用户保存并完全重启。最终重启后的真实 desktop 复验见下一节。
- SSH 对端：.tmp-tools/e2e-ssh-server.mjs，使用 ssh2 Server 在本机回环提供密码认证、TOFU 主机 ed25519、PTY shell 回显、exec 采集输出与 SFTP 根目录。真实 ssh2 协议/流/文件系统调用；远程内容为验收夹具，不是生产主机。
- 用户界面：通过已加载的 ego-browser Chrome 真实页面，在真实 DSH Web GUI 内点侧栏、按钮、输入键盘并下载文件；非仅 curl API。

## 用户 desktop 重启后的当时修订（第四轮核心构建）验收（2026-12-24 22:29–22:34）

- 用户已保存并重启 DSH。本次使用真实 desktop profile（不换隔离 DSH_HOME、不重启桌面）；在真实的 DeepSeek Harness 桌面窗口内用 CUA 操作，保存截图位于 docs/evidence/desktop-acceptance-*.webp。
- 重启后进入「远港 ShellDock」，真实窗口出现本轮最终 UI：布局与尺寸、键盘帮助、选项中心、存储管理，监控/会话/终端/工具四区，以及文件/传输/隧道/进程/网络/命令六页。确认最终工作区构建已载入，不再是仅等待重启的状态。
- 通过真实桌面「新建连接」表单输入并保存「产线验收 · 重启后真实桌面」：tester@127.0.0.1:22422，密码存 DSH 凭据服务；从快速连接列表以 Enter 发起连接，真实界面弹出【首次连接 · 请核对主机指纹】，核对后信任并连接。该新主机及凭据是用于本次验收的本机回环夹具配置。
- 真实 desktop 终端：点击终端捕获焦点后，以真实逐键事件输入 whoami + Enter，桌面输出 $ whoami / tester；按 F6 后 UIA 确认焦点位于「命令输入」而非远端，逐键输入 pwd + Enter，终端输出 $ pwd /home/tester；随后真实终端仍保持已连接。真实监控显示 CPU 0.0%、内存 37.5%、网络 ↓0 B/s ↑0 B/s、e2e-shelldock · 127.0.0.1。
- 真实 desktop 工具页：进程实际显示「3 个远端进程 · 采样于 22:30:19」及 PID/用户/CPU/内存/命令表；网络页出现 ESTAB 条目；命令页点击内置 whoami 快捷命令返回「退出码 0（无输出）」（夹具对非监控命令返回空输出，不伪造 stdout）。
- 真实 desktop 存储管理：点击页头打开独立对话框（不是第七工具页），实际显示 SQLite schema 3 / WAL 用量；点击「创建备份」后界面出现「备份已创建」「1 份备份」，随后点击「校验所选备份」出现「所选备份校验通过」「备份校验：通过 · 与备份记录一致：是」，点击「校验整体完整性」出现「整体校验：通过 · blobs 3 · archiveRevisions 0 · archives 0 · backups 1」。真实数据目录 C:/Users/lenovo/.dsh/data/shelldock/ 生成 backups 目录。未在真实 desktop 上执行压力/掉电/恢复。
- 本机回环夹具在连接期间记录 connections=3、shells=2、execs=120；真实桌面连接连续存活约 4 分钟，周期监控采集持续，不是只验证握手。真实 desktop 本轮未重做上传/下载（文件列表可见夹具已有文件；上传下载字节证据来自隔离真实宿主），也未验收原生托盘/退出或人工读屏。
- **验收后清理：**已通过真实 desktop 界面断开关闭验收会话，UIA 确认「尚未连接任何会话」「还没有 SSH 会话」；随后在连接管理器将验收主机标记为已删除，界面显示「0 台主机 · 0 个文件夹」，并确认已无打开标签。验收所建本机回环夹具进程已停止。真实 desktop 由软删除语义保留的审计/备份文件未手工清除；为验证存储而创建的备份保留在用户数据目录 backups/ 中。

### 真实 desktop 证据

| 场景 | 截图 |
| --- | --- |
| 重启后当时构建（第四轮核心）已连接：四区六页、监控数值、欢迎提示 | [desktop-acceptance-01-connected.webp](evidence/desktop-acceptance-01-connected.webp) |
| 真实终端键盘与 F6 命令栏：whoami→tester、pwd→/home/tester | [desktop-acceptance-02-terminal.webp](evidence/desktop-acceptance-02-terminal.webp)、[03-command.webp](evidence/desktop-acceptance-03-command.webp) |
| 真实进程与网络工具页 | [04-processes.webp](evidence/desktop-acceptance-04-processes.webp)、[05-network.webp](evidence/desktop-acceptance-05-network.webp) |
| 快捷命令 whoami 退出码 0 | [06-commands.webp](evidence/desktop-acceptance-06-commands.webp) |
| 存储管理入口、创建备份、校验通过 | [07-storage.webp](evidence/desktop-acceptance-07-storage.webp)、[08-backup.webp](evidence/desktop-acceptance-08-backup.webp)、[09-verified.webp](evidence/desktop-acceptance-09-verified.webp) |

## 已完成的端到端验收

| 验收场景 | 观察/断言 | 证据 |
| --- | --- | --- |
| 真实 DSH 加载与入口 | 未连接时 ShellDock 入口位于「新会话」下方/插件上方；打开后真实 DOM 出现四区（当前会话监控、会话与连接、终端、工具）与六工具 tab（文件/传输/隧道/进程/网络/命令），不自动抢主面板 | [工作台连接后截图](evidence/real-dsh-connected.png)；早期入口截图在 .tmp-tools/ego-r1.png |
| 主机与凭据 | 通过真实 UI/API 保存 E2E-Demo tester@127.0.0.1:22422；密码存隔离 profile 的 DSH 凭据服务；首次 TOFU 弹【首次连接·请核对主机指纹】，信任后连接 | 连接成功标签「E2E-Demo · 已连接」；隔离 sqlite known_hosts 与 sessions |
| 真实交互终端 | 点击终端获得焦点，键盘键入 whoami+Enter，终端渲染自测夹具输出：$ whoami / tester；再在命令栏键入 pwd+Enter 得 $ pwd /home/tester；终端保留会话且连接超过原 8 秒超时仍保持 | [终端输入输出截图](evidence/real-dsh-terminal-input.png)；/terminal/list 返回 open、自适应 cols/rows、seq递增；SSH 日志 sessions 未掉线 |
| 实时监控 | 监控面板显示 CPU 0.0%、内存 37.5%、网络上下行 0 B/s 与 e2e-shelldock · 127.0.0.1；/monitor/sample available:true 返回 CPU、内存8388608k/available等、网络计数与采样时间 | [连接后工作台截图](evidence/real-dsh-connected.png)；监控恢复前连接8秒掉线，修复后稳定 |
| 远端文件与上传 | 断开/连接后文件页读 logs/、welcome.txt；隐藏 input.xd-file-input 选择本机73字节含中文的 upload-fixture.txt，真实 POST /transfers/upload 成功，远端内容出现；传输列表最终态 done 73/73 | 上传 transfer f1f44598-8dce-4c33-ada5-710bb3ba5608；远端 .tmp-tools/e2e-ssh-root/upload-fixture.txt 与源 cmp 一致 |
| 下载保存到本机 | 在文件页选中 upload-fixture.txt 点下载所选，切传输页点「保存到本机」，真实浏览器下载事件产生；下载 transfer 9256f4c9-ca92-4c01-b2b7-a14edb7d34cf | Ego waitForEvent(download) 并 saveAs .tmp-tools/downloaded-upload-fixture.txt；源/远端/下载件 cmp 字节一致，name=upload-fixture.txt |
| 进程页 | 显示「3 个远端进程 · 采样于…」真实 DOM表格：PID4242 tester 12.5%/4.2% node e2e-ssh-server；5001 tester 0.4%/1.2% bash；1 root0% init | [进程页截图](evidence/real-dsh-processes.png)；/processes 200解析 SSH exec输出 |
| 网络页 | 显示1条 tcp、本地回环，服务端口22422，状态 ESTAB，进程4242；由 /network 返回解析自 ss夹具输出 | Ego 真实页面 DOM 读取与 /network 响应；真机检查脚本 .tmp-tools/e2e-round36.mjs 输出 ESTAB 条目 |
| 快捷命令 | 命令页真实键入名称 Disk usage / 命令 df -h /，添加后点击运行快捷命令，界面出现「Disk usage df -h / 退出码 0（无输出）」；走真实 SSH exec 回调与退出码 | .tmp-tools/product-14-commands.png；夹具仅对监控/进程/网络命令返回具体输出，其它命令返回0空输出，不伪造结果 |
| 布局/主题与可读性 | 真机深色主题下顶栏、监控三指标、终端等宽字体、工具表头、文件/进程表可读；修复扩展 CSS 未挂到已激活分支的问题后，终端固高、横向溢出消失 | 精修前 .tmp-tools/product-04-live.png 体现溢出；精修后 [real-dsh-connected.png](evidence/real-dsh-connected.png) 与终端输入截图 |
| 关闭默认行为 | 默认 confirmCloseSession=false 时点击真机标签×立即断开、无 dialog、session列表归零、标签移除；这是即时关闭行为，不证明开启确认分支成品通过 | .tmp-tools/e2e-round39.mjs 输出，会话被主动关闭 |

## 真实集成中发现并修复的缺陷

1. **监控打断真实 SSH 连接。** ssh2 1.x 的 client.exec 同步返回 Client 自身 EventEmitter，而真实 channel 在异步回调；旧监视代码把返回值当流，回调 channel 被忽略，导致请求无输出并超时。修复为只 attach 回调里的真实 channel（src/host/monitor.js）；新增真实语义单测（exec 返回 Client、回调 channel异步发数据），test/monitor.test.js 17/17；修复后真机采样成功，连接稳定。
2. **验收服务器 SFTP open 标志错误。** 夹具错把 Node fs.constants 用于 SFTP 协议 flags，导致第一次上传 SFTP_NO_SUCH_FILE（传输队列如实显示失败/重试）。修夹具 READ/WRITE/APPEND/CREAT/TRUNC 映射并重启；成功上传/下载三处字节一致。失败记录证明 UI错误展示/重试未假成功，未删除历史。
3. **验收服务器 exec 通道未发 finish。** 夹具需 stream.finish 后 close 才正确产生结束事件；修后真实 exec 流正常收 DATA/EXIT/END/CLOSE，从而打开交互终端不再连环失败。
4. **真机扩展样式未生效。** app.js 已激活渲染分支起初只拼 STAGE2_STYLE，漏 window.__ShellDockExt.STYLE，导致 .xd-term 默认 block 高度溢出到3009px、监控网络值丑陋；修复三处 style 输出、resize 公式留给滚动槽避免横向滚动、监控网络值两行自适应。真实重启重新截图验证固定高度257/工具区可读。
5. **宿主启动/热更新注意事项。** 进程内模块不随磁盘修改自动重载；本轮多次重启隔离宿主加载修复。运行中用户 desktop 没有重启，不把隔离新的完成态当作该进程已更新。

## 第四轮补齐 · 自动化与验收增量

- **可访问性与纯键盘。** [verify-stage01-accessibility.mjs](../test/browser/verify-stage01-accessibility.mjs) 在真实 Chrome 生产 API/真实回环 ssh2 下跑通 9/9 组、321 断言：键盘启动/布局滑块与保存/设置重载持久化，真实连接、TOFU、标签、终端 `whoami` 与 `pwd`，普通 Tab 仍输入 shell，F6 仅转移焦点至命令输入框且不发送字节，可继续 Tab 工具页或打开存储管理；对话框 Esc/焦点归还。计算对比度：深色焦点环最低4.19:1、浅色3.58:1（≥3:1），字段深13.34:1、浅18.90:1（≥4.5:1）；40个焦点环采样、8字段对比。真实 NVDA/JAWS/VoiceOver、高对比度、系统缩放和用户人工验收不计入。
- **多窗口隔离。** [verify-stage01-multiwindow.mjs](../test/browser/verify-stage01-multiwindow.mjs) 真实 Chrome 同源两个页面共享 SQLite/生产 API：各页标签计数和选中互不串，后台会话全局仍在；切回聊天再返回工作台保留该页标签/选择；选中标签强调不被搜索输入焦点覆盖。独立重跑 RESULT:34 checks passed,0 failed。
- **关闭确认与传输取消。** [verify-stage01-close.mjs](../test/browser/verify-stage01-close.mjs) 真实 Chrome+生产服务+真实 ssh2：取消关闭零变化；确认仅终止目标会话1个running+2个queued传输、销毁该会话通道，其它会话传输继续；保留 terminal；beforeunload 依开关/活动决定是否阻止。13 PASS，3 SKIP（OS 原生窗/托盘退出、立即握手取消、下载 fastGet 单独取消未自动驱动）；SKIP 不签收。
- **存储管理。** storage-admin API 14项测试通过，提供配额状态/设置/执行、VACUUM INTO 备份与校验、哈希匹配恢复、旧档查询/导入/清理/撤销、脱敏审计导出、同步信封。页头可访问「存储管理」对话框可调用面板；不是用户桌面真实迁移/配额/掉电或完整同步UI验收。
- **首轮全量失败与修复。** 补全后首轮全量回归在 `verify-stage02-live.mjs` 因每窗初始目录读取两次（首次 effect + EventSource 首次 onopen）超时；app 改为首次 onopen 不重复、仅重连 onopen 再同步，单跑/最终全量通过。
- **真实 DSH 隔离验收。** 上述真实二进制/真实页面/真实回环 ssh2 证据保留；补充 F6 代码与扩展回归。隔离阶段未重启用户 desktop；用户随后保存并完全重启，当时修订（第四轮核心构建）已在真实 desktop 完成核心复验；后三轮为自动化增量，见「用户 desktop 重启后的当时修订（第四轮核心构建）验收」。隔离与真实 desktop 两套证据仍不能替代 421 条 AC 全量逐条签收。
- **最终自动化。** `npm run check`通过；`npm test` **163/163通过**；`npm run test:browser`最终后台完整重跑 **exit 0 / 146 PASS / 无 pageerror**（日志 `.tmp-tools/final-r4.log`）。需求基线139项421 AC未改；Stage01状态：11 自动化/隔离通过、13 部分、1 未交付（SET-05/3，25条）；Stage02：13项39 AC 原基线自动化通过 + 新增扩展范围，整体真实desktop签收0/421。Stage03–15仍为计划目标。

## 第五轮 · 在一次 desktop 重启验收之后继续推进的双终端分屏

- **新增真实客户端功能。** 针对“是否还有能继续完成的”复查后，补上双会话终端对比分屏：非活动已连接标签的 ⇄ 按钮可将该会话与当前会话并排，两路有独立键盘/命令栏/PTY 流；取消对比不重连，历史保留，切回活动标签回收对比视图。可访问名/role/aria-pressed 随状态变化。
- **验证口径。** npm run check 通过；npm test 163/163；npm run test:browser 重新全量 exit 0、146 PASS、0 pageerror。扩展测试真实 Chrome + 生产 API/终端/SSE + 真实回环 ssh2 新增 PASS split-terminal：两路独立输入只增加各自终端 seq，历史与连接保留。此次是真实 Chrome 自动化，不是桌面窗口人工验收；桌面验收图仍是第四轮构建，不能冒充验证了第五轮新分屏。
- **仍未覆盖。** 终端对比分屏不是任意面板分屏/拖放重排，也没有新增独立第四分隔条；托盘/原生主窗关闭/退出仍受宿主接口边界限制，真实掉电/ACL/长时压力、读屏人工与同步应用未签收。Stage01计数保持11/13/1，Stage02 13项39AC原基线自动化通过，421AC全量签收仍0/421。

## 第六轮 · 面板同列上下换位与真实高度约束

- **新增可操作界面。** 「布局与尺寸」增加两组上下换位按钮：会话置顶/监控置顶、工具置顶/终端置顶。可用鼠标/键盘 Enter 切换，按钮 aria-pressed、动态可访问名、左右分区 DOM 顺序和物理几何同步；偏好写入同源 localStorage，新页面挂载恢复，全部恢复默认同时恢复顺序与默认尺寸且保留当前活动工具。
- **布局修复。** 分隔条换位后，拖动及方向键按屏幕上的物理方向计算，底部固定区 ArrowUp 增长时上方分隔条上移；左右列改为固定区/分隔条/弹性区的三轨网格，外壳采用确定可用高度。布局控制条仍占流内空间，窗口极矮时可能触发根层滚动，不宣称任意高度零滚动。
- **本轮验证。** npm run check 通过；npm test 163/163；npm run test:browser 最终 exit 0、147 PASS、无 pageerror。首轮全量曾在旧 verify.mjs 的 layout keyboard commit 等待处瞬态超时，单跑基础套件通过，第二次全量通过；该等待并非第六轮新增断言。扩展真实 Chrome + 生产 API/services + 真实回环 ssh2 新增 PASS panel-order：换位后键盘物理移动分隔条、localStorage 新挂载恢复和默认重置；Node 设置模型单测新增5条。
- **证据边界。** 该增量在真实 desktop 重启验收后实现，只经重建客户端的真实 Chrome 自动化验证；真实 desktop 窗口验证的是第四轮核心链路，未再次重启桌面做第五/六轮人工复验。Stage01计数保持11/13/1，Stage02仍13项39AC自动化，421 AC全量签收仍0/421。

## 第七轮 · WS-07 布局自适应、极值与紧凑监控

- **实现。** `solvePanelHeights(gridHeight, layout)` 按实际网格高度给终端/监控动态上限、工具弹性区至少 300 DIP；缩窄只限制显示、不把临时上限写回用户布局，放宽后恢复。监控矮区三行紧凑显示 CPU/内存/网络与主机/IP；终端长行自适应列宽且无横溢。保留三根分隔条，优先四方向可读与持久化正确性；未新增第四独立手柄。

- **验证。** `npm run check`通过；`npm test` 163/163（旧几何单测由旧的890求和修正为真实30 overhead=870+30，并新增动态上下限断言）；`npm run test:browser` 最终全量 exit 0、154 PASS、无pageerror（`.tmp-tools/final-r7-browser3.log`）。回归中修复真实可访问性时序缺陷：页头布局/键盘帮助改悬浮层，不再压缩网格导致滑块不可调；选项中心保存中保留对话框内焦点、关闭时单次同步归还，移除延迟重复聚焦，防止抢走随后移到搜索框的焦点；未放宽旧断言。扩展套件新增7条 PASS：默认几何、真实指针拖三根到边界、双击复位、键盘/Home/End与SQLite、fresh page重载、500px窄窗堆叠不横溢并回宽恢复且不改持久layout。终态实测1500x1000可用网格883：监控下限110/上限640、终端下限300/动态上限553、工具300时监控IP、终端行、文件表头及首行均可见。

- **边界。** 该轮写于用户desktop重启验收之后；真实desktop窗口最后人工验证仍是第四轮核心，第七轮仅由真实Chrome+生产API/services+真实回环ssh2自动化验证。第三/四独立重排/完整工作台分屏、真实压力掉电权限、真实读屏人工与完整同步不做签收；421 AC全量成品签收仍0/421。

## 第八轮 · 按用户最终确认收窄至 Stage 01/02 原 AC（2026-12-25）

- **范围与结论。** 用户明确只按 Stage 01/02 原 AC 补齐，超范围不做；SET-05/3 托盘/退出/最后实例不交付，不要求插件接管宿主托盘菜单、原生关窗/菜单退出或最后实例计数。最终 Stage 01 **23/25 自动化/隔离通过、1 条部分（SET-05/1 原生主窗/菜单退出矩阵）、1 条范围外不交付（SET-05/3）**；SET-05/1 的插件可控标签×已连接/连接中/未连接×确认开关路径已有正反例，但宿主原生部分不能由插件冒充已测，因此整条保守保留为部分。Stage 02 原 **13 项 / 39 条 AC** 自动化/隔离通过。逐条见 [Stage 01 状态](stage01-status.md#逐条-ac-对照25-条)；此前第一至七轮记录反映当时快照，以本节最终结论为准。
- **设置真实生效、保存失败与坏值恢复（SET-01/1、/2）。** [真实 Chrome 设置回归](../test/browser/verify-stage01-settings.mjs) **21 PASS**。设置收为 **13 项 / 5 组**，移除 `general.language`、`terminal.linkOpen`、`sync.conflictPolicy`、`sync.wifiOnly` 四项未接线项；逐项实测减少动效、网格、窗口关闭确认、选区复制、右键粘贴、SFTP 覆盖确认、传输并发 1/2/4、监控采样间隔、自动选中、会话关闭确认、光标形状、编码与 keepalive。延迟类设置仅用于下一新连接/重连，当前终端 ID/buffer/seq/历史不变；GBK 真正经回环 PTY 渲染中文、keepalive 检查真实 ssh2 参数。真实 SQLite 外部 `BEGIN IMMEDIATE` 锁使保存返回 **503 `STORE_BUSY`**，界面可见未保存、旧设置与终端/CSS 不变，保留草稿；解锁后不改草稿重试只提交所选 2 项，其余 11 项保留。同一 patch 的未知枚举返回 **400 `INVALID_VALUE`**，有效兄弟值也不落盘。冷启动坏 JSON/非法数/未知枚举时 4 行坏值逐键回退、9 个有效值保留；持久状态条显示全部 **5 条警告**，13 个控件读净化值；保存修复后警告清除并全部落盘。剪贴板为浏览器受控 stub；SQLite 锁是真实外部锁故障，不冒称物理坏块或满盘。
- **后台连接不抢焦点、关闭与取消准确（SET-04/1；SET-05/1、/2）。** [关闭/取消/自动选中/焦点回归](../test/browser/verify-stage01-scope.mjs) 最终 **16 PASS / 1 SKIP**。增强断言以 DOM 元素身份严格验证：打开管理器聚焦首控件，正常关闭、Escape 取消或自动关闭后焦点都回到原来的「连接管理器」按钮，不落入 `BODY`、旧行、新标签、终端或新建连接。自动选中关时，在真实密码握手被夹具挂起期间连接 C 仍保留 A 的活动/对比分屏与旧终端、键盘 `pwd` 只走原主 A；C 为后台未读且不预建终端，完成后也不抢焦点。自动选中开时双击 D 只建一次连接、立即选中并清未读、新终端/提示正确；旧 C 保持后台未读、旧终端未被杀。挂起的连接中标签取消不发送 cancel/disconnect，原 selected/pending auth/client 不变，释放同一次握手能正常连通；确认仅取消该 attempt 并回退旧终端。A 上传与 B 下载运行中再加 3 个排队作业，取消或确认 B 只清 B 的 2 项，B 下载保留部分进度、真实 SFTP 读取句柄关闭、B 队列取消；A 运行写不受影响且下一上传自动提升。主/对比分屏的 Ctrl 取消入口均覆盖。SKIP 为明确不交付的宿主原生生命周期/无头原生提示，不计通过。
- **存储存档故障注入与边界（SET-10/1–5）。** Node 最终 **171/171**，新增用例见 [set10](../test/storage-set10.test.js) 与 [set10-more](../test/storage-set10-more.test.js)。涵盖真实 SQLite 事务提交后对子进程 `SIGKILL` 并重开/复制 db+wal+shm、真实 busy/约束失败/`SQLITE_FULL` 模拟/发布重命名 `EPERM` 零半提交；真实旧 v1→v3 迁移及回滚重试、旧档分类台账/清理失败保留、高版本只读拒写；独立 worker 线程+SQLite 备份 API 校验/恢复、Windows `icacls` **真实拒写**与撤销 ACE 后旧库/新备份逐字节一致、截断/坏档隔离留现场并选最近可用备份；写前扫描恶意存档字段、审计脱敏、关闭后主库/WAL/SHM/备份无业务标记秘密、整体 AES-256-GCM 信封固定字段及解密往返；多版本配额/空间压力下只淘汰允许项并保留 pending/conflict/failed_rollback，移除级联与 WAL checkpoint 重开哈希一致。**边界：**未做真实物理掉电/硬件 EIO/满盘或长时间压力；秘密识别按已知模式/标签，不保证任意无格式高熵编码；普通受管工作副本/远端文件/冲突副本/导入源/第三方文件不被扫描改写；整体密文信封不是网络同步 UI、冲突合并或自动解密应用。
- **可访问性回归的现代颜色解析。** [可访问性回归](../test/browser/verify-stage01-accessibility.mjs) 该轮最终 **9/9 组、321 断言、205 次键盘事件、40 个焦点环样本、8 个字段对比样本**，设置和存储对话框可返回原入口。测试发现 Chrome 可将 `color-mix(in srgb, … transparent)` 的 computed style 序列化为 `oklab(...)`，旧解析器抛 `unparsed color`；仅扩展测试的 OKLab→线性 sRGB→gamma 标准转换，没有改产品 CSS 或降低断言门槛。最终焦点轮廓对比最低深 **4.19:1** / 浅 **3.58:1**（门槛 ≥3:1），字段文本最低深 **13.34:1** / 浅 **17.40:1**（门槛 ≥4.5:1）。未做真实 NVDA/JAWS/VoiceOver/系统高对比人工验收。
- **最终全量回归。** `npm run check` exit 0；`npm test` **171 tests / 171 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo**，exit 0；真实系统 Chrome + 临时 SQLite/生产 API/services + 本机回环真实 ssh2 `npm run test:browser` **exit 0 / 191 PASS / 4 SKIP / 0 FAIL、0 uncaught pageerror**（`.tmp-tools/r9-browser-final2.log`）。最终 4 SKIP：旧关闭套件 3 条（宿主原生 OS/托盘退出、旧夹具不能稳定构造连接中取消、旧脚本未单独驱动下载方向取消）与 scope 套件 1 条（明确排除的宿主原生生命周期/无头原生提示）；其中连接中挂起握手取消/确认和混合队列运行中下载取消已由最终 scope 套件独立真实覆盖，但旧 SKIP 保留且绝不计 PASS。多窗口 34 checks、旧关闭 13 PASS / 3 SKIP、扩展（终端/文件/监控/布局极值等）继续通过；Stage 02 原回归未放宽。
- **证据边界。** 真实安装 DSH 0.3.0-rc.5 的隔离 profile 成品上传/下载/终端等证据仍有效；真实 desktop 的最后一次人工复验仍是用户保存重启后当时加载的第四轮核心构建，不是最终第八轮构建。第五至八轮全部只由真实 Chrome 自动化验证；本轮没有重启或再次人工操作真实 desktop。远程对端是回环真实 ssh2 协议夹具，不是公网/物理 Linux；未做真实机硬盘断电/EIO、真实读屏人工、全部系统缩放/多显示器组合。按最终范围，隧道/托管密钥库/代理认证/任意跨列重排/完整工作台分屏/远端同步应用与 Stage 03–15 新交付不作签收，历史保留的终端/SFTP/监控/存储增强不扩张原 AC；**421 条 AC 全量成品签收仍为 0/421**。

## 第九轮 · Tideglass 视觉整改、无障碍修复与恢复演练（2026-12-25）

- **用户授权与范围。** 用户反馈本地连接、命令和备份正常但恢复未试，且画面远不如原型；授权用真实本地连接测试并大幅改善视觉/动效，不损功能与可访问性。该轮为独立设计/恢复验证，按 m03609 不新增 Stage 03+ 功能、不改变原 AC 映射。原历史脏工作区全部保留，不 commit/reset/清文件。
- **Tideglass 视觉系统。** 新增独立 [polish.css](../src/client/polish.css)（墨海径向光、薄荷/琥珀/紫蓝状态、玻璃高光、统一圆角层次、紧凑监控、行卡/终端/设置/对话框/焦点环和响应式），由 [ext.js](../src/client/ext.js) 导入、esbuild 文本加载并合入现有根样式注入；没有远程字体/资源。未替换 React 控件、业务流程、ARIA、键盘、拖动或分隔条。[工作台](evidence/tideglass/after-02-workbench.png)、[未连接](evidence/tideglass/after-01-empty.png)、[存储](evidence/tideglass/after-03-storage.png)、[设置](evidence/tideglass/after-04-settings.png)、[管理器](evidence/tideglass/after-05-manager.png)、[紧凑](evidence/tideglass/after-06-compact.png)是当前真实 Chrome + 隔离生产 API/SQLite 的虚构主机截图，不是最终真实 desktop 截图。`after-07-mobile.png` 仅记录宿主模拟侧栏 234px 挤入的边界；真实响应式结论来自隐藏侧栏 solo 390/480，并非把 156px 宽组件伪称正常移动布局。
- **实际渲染缺陷修复。** 1）SettingsDialog 的 `h(nav)` 未正确闭合，使设置 pane 被嵌在导航、footer 落到 `.sd-modal-main` 第二列；旧桌面 pane 仅约159px、390时面板越界。修复两处 JS 括号层级后，桌面设置 modal 360,180,880,640、pane宽约698、正文说明≥240；390 pane宽368、说明约213、footer独立全宽，截图和实际几何均重验。2）连接管理器文件夹名把虚拟节点与字符串直接相加，并把整个文字设成 `aria-hidden`；修复为节点正常渲染，折叠箭头单独隐藏，真实生产 API 创建字符串名 `生产环境` 后，桌面/390 可见文本正确、无 `[object Object]`，按钮 role=button 的准确可访问名称即文件夹名。3）选中态样式改用分开的 `background-color` 与 `background-image`，保留真实非透明背景和渐变高光，恢复旧 a11y 检查及选中行 hover 稳定性；没有删除或放宽旧断言。
- **新视觉回归 63 断言。** [verify-tideglass-visual.mjs](../test/browser/verify-tideglass-visual.mjs) 最终 exit 0 / **TIDEGLASS_VISUAL_OK 63 assertions**，已加入 `test/browser/run.mjs` 和 `npm run check`。含实际 token/计算样式、10 档宽度（1600、1366、1280、1024、900、768、640、480、390、320）、页文档无横向滚动、390/480真实可用宽度、普通动画与两种 reduce 源归零、设置桌面/移动结构、语义、键盘/Space/保存/Escape 返回、选中背景稳定性、管理器名称/可访问名。独立审计认可 Tideglass 统一且明显改善，主要留待以后的是信息层级偏弱、小字/按钮密度、装饰预算和 Manager/Storage 极端窄宽；不宣称所有页面视觉完美或全部人工签收。未重跑独立审计代理的最后一次报告，最新该轮由本回归与保存截图证明。
- **恢复演练使用真实生产存储/API，操作只在隔离副本。** [持久报告](evidence/restore-drill/report.md)、[摘要](evidence/restore-drill/drill-summary.json)、[断言原始结果](evidence/restore-drill/assertions.json)：**68/68 独立断言通过**。真实用户数据的 SQLite/WAL/SHM 与两份备份通过 SHA/大小/mtime 前后不变；真实 `restore.lock`、`recovery-required.json` 始终不存在。仅复制不可变真实输入至隔离临时目录、临时回环端口，不读取/输出真实密码，不对真实 DSH 重启或替换。工具自动化驱动生产 `restoreLatestValidBackup` 与 `handleStorageApi`，未在真实 UI 点击恢复；用户原数据库未执行恢复。
- **演练确认的正常语义。** 按原新 backup ID 恢复成功返回 200，恢复的是原新恢复点：新版主库大小/SHA/schema一致、旧 store 重开并保留身份/回调，本地 lenovo 主机与已软删 tester、settings/known_hosts、layout 文件/修订保持；快照之后才登记的 audit/备份登记回到快照值，两份原物理备份文件不变、不自动新建普通备份。按旧 ID 恢复则是整库快照语义：回到旧时点，会少掉该快照之后的本地主机与设置/布局改动，tester 删除标记随旧快照回退、rev回升、备份记录为空；物理存档文件仍在不代表历史业务记录被合并。这是必须向用户区分的两个恢复点，未把旧 ID 恢复说成只回滚某个文件。
- **演练确认的拒绝/失败保护。** 七种非法请求（不存在/畸形ID、路径穿越、方法/内容类型等）为400/404/409安全拒绝且主库/备份/对象无变化、无残留；仅候选备份损坏且按 ID 恢复时主库不变、校验返回409 `BACKUP_HASH_MISMATCH`并拒绝、失败重试不适用；外部合成锁409 `RESTORE_IN_PROGRESS`、不改主库且不偷删外部锁；`after-swap` 故障注入得到 `RESTORE_FAILED`/rolledBack，原逻辑快照主库不变、无残留。候选损坏后的 `latest` 行为特别见下，不与显式按 ID 恢复混淆。
- **三项重要风险及证据边界。** A）当前最新备份损坏时，`latest` 会静默回退旧完好备份，200成功只带 `warnings: []`，无 rejected/degraded/fallback 字段；备份坏了是客观原因但用户无法从此次响应看出降级。按该损坏ID显式恢复则能409拒绝。B）若先误恢复旧快照，在未选择回原新物理点前先创建普通备份，新备份可持续产生、驱动 latest 指向刚生成的新旧态，使原新恢复点无法再经 latest直接选到；原物理文件未删，但 latest 选择被遮蔽。C）连续备份相同内容仍新建不同文件（整份SHA查重），未登记/孤儿备份不在 verifyIntegrity 遍历范围，可能整体校验仍ok而未覆盖它们。源码定位及修复建议详见归档报告；本轮未擅自改恢复策略/存储算法，不把这些风险美化成全部可靠性通过，也不在证据不足以证明违原AC时私改23/1/1。后续若要为用户承诺抗误操作/报警可见/回收空间，应先补这几项并专项复测。

- **最终回归发现并修复的视觉兼容问题。** 第一次 r15 最终全量 Chrome 在设置套件测试正常遮罩的既有契约时失败：Tideglass 把普通遮罩动画改名 `sd-backdrop-in`，旧回归要求该层正常时计算动画名 `sd-fade`、减少动效时 `none`。已恢复既有 `sd-fade` 名称并保留新淡入/清晰效果，未改旧断言。单跑后又发现显示网格关闭（`layout.showGrid=false`）时旧素面语义被 Tideglass 的背景/阴影/装饰线覆盖（computed background alpha 0.7，应透明）；修为 rest 与 hover 都透明背景、透明边框、无阴影/背景滤镜、隐藏装饰顶线，保留控件与终端。r17 设置套件恢复 **21 PASS / exit 0**（`.tmp-tools/r17-settings.log`），重新构建后再跑最终 r17 全量。中间 r15 全量 exit1 不冒充通过，最终数据只取 r17。
- **最终自动回归与安装。** `npm run check` exit 0；`npm test` **171/171**，0 fail/skip，exit0（`.tmp-tools/r15-unit-final.log`）；可访问性最终单跑 **9/9组、321断言、40焦点环、8字段、206次键盘按压、设置/存储焦点归还** exit0（`.tmp-tools/r13-a11y.log`）；Tideglass 63断言；系统 Chrome 全量 **254 PASS / 4 SKIP（exit 0）**（`.tmp-tools/r17-browser-final.log`）。4条历史 SKIP 不计通过。最终 `client.js` 385691 bytes / SHA-256 `7c870d9356959bf088d086343f3bd9c2533dfbd6d2e629ddce04718419f031ca`，与 desktop profile 中 `C:\Users\lenovo\.dsh\profiles\desktop\node_modules\@local\shelldock\client.js` 的 SHA 相同；安装入口是工作区 junction。通过 CUA 对该已打开窗口发送过后台 Ctrl+R，但仅凭 AX 确认不能宣称真实窗口已显示最终 Tideglass；仍以历史第四轮人工验证与第九轮自动/截图证据严格分开。

## 工作区与 Git 说明

- 历史 Git 事故说明保留：验收中曾发现 .git 的 HEAD/config/index/logs 缺失（根因未定位），对象包、分支与远程引用仍在；已恢复 HEAD 为 `main` 的 `64187b2` 并重建索引，删除恢复时误生成的示例 remote 段；原始 config/index 元数据无法完全还原。当前最终核对 HEAD 仍为 `64187b2 feat: deliver Stage 02 ShellDock connections`。
- 全部实现、测试、验收与文档改动仍**未提交、未推送**；本轮未改写需求基线、历史提交或伪造测试输出。`.tmp-tools` 仅保留运行日志/临时脚本，不是产品交付依赖。
