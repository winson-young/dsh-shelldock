# ShellDock · 实现细节与验证记录

[返回首页](../README.md) · [功能与实现](#已实现并验证的能力) · [外置编辑的覆盖边界](#外置编辑的覆盖边界) · [运行验证](#运行验证)

以下按交付批次保留原有开发记录。各批的测试数量对应当时的版本，不等于当前版本的桌面验收结果。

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

本次在 Windows、Node.js v24.22.3 运行 `npm run check` 和 `npm test`，均退出 0：434 项中 433 通过、0 失败、1 跳过（POSIX 执行位）。未重跑插件浏览器套件或做新版 DSH Desktop 签收。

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
| 工作台与设置 | [client.js](../client.js)（由 [ext.js](../src/client/ext.js) 与 [app.js](../src/client/app.js) 构建）：DSH 侧栏与独立主区、顶部会话、服务器导航、五项工具与底部监控、可拖动或用键盘调节的分隔条、[**22 项 / 5 组设置**](../src/shared/settings.js)分组保存（每项都有消费方与即时、下一连接/终端或下次打开文件生效的时点）、布局/偏好 SQLite 恢复、保存失败保留草稿与旧值、冷启动坏值逐键回退并显示全部恢复警告、后台新标签与关闭确认。每窗口标签/活动会话经同页重挂载保留，切回聊天不丢；跨浏览器窗口计数隔离、选中强调与焦点分离。管理器自动关闭将焦点严格归还原触发按钮。支持会话内分屏和跨会话对比。只持久化服务器栏宽度、工具宽度、终端高度、当前工具及两侧显隐。无效旧布局重置为默认值，不转换旧槽位。 |
| 键盘与可访问性 | 页头提供 `命令面板`、`选项中心` 与 `更多操作`；帮助和存储管理收在更多菜单内；选项/存储管理弹窗拦截焦点、Esc 关闭并归还焦点；状态点具可访问名称；深/浅色焦点环与字段对比度在隔离 Chrome 实测达标。终端内普通 `Tab` 仍发补全给 Shell，`F6` 只离开键盘捕获并聚焦命令输入框，不发送输入。 |
| 会话标签 | 无活动会话时可返回欢迎页，空白标签不计入会话数。支持拖动排序、临时重命名、复制、断开、重连和关闭。断开后末屏只读，重连保留名称、分屏布局与主屏历史，但建立新 Shell，不迁移备用屏。分屏 × 只关该屏，标签 × 关闭整个会话，多分屏时先确认。[SSH 保活](../src/host/keepalive.js) 逐跳独立，默认 30 秒，可设 0–3600 秒（0 关闭），连续三轮超时主动断开。 |
| 交互终端 | [terminal.js](../src/host/terminal.js)、[terminal-view.js](../src/client/terminal-view.js)、[terminal-core.js](../src/client/terminal-core.js)：真实 SSH PTY、输入/输出流、自适应尺寸、滚动、ANSI 颜色与控制序列、命令栏；编码与块/竖线/下划线光标形状只应用到下一个新终端，当前终端不重建；在连接关闭时回收。 |
| 远端文件管理（04.1–04.7） | [file-browser.js](../src/client/file-browser.js)、[upload-source.js](../src/client/upload-source.js)、[file-browser.css](../src/client/file-browser.css)、[transfer-dialog.js](../src/client/transfer-dialog.js)、[api-remote.js](../src/host/api-remote.js)：按会话隔离的双栏 SFTP 浏览与地址栏、五列排序、中文/英文类型标签、当前目录非递归筛选；表/空目录/目录树右键新建文件与文件夹、F2 或菜单重命名，以及确认后普通 SFTP 递归删除、进度、取消未发请求与部分失败通知。目录链接只删链接自身；删除调度每连接最多 16 个活动请求。04.4 增加上传前逐项冲突说明、覆盖/跳过/取消决策及失败重试的实时重检。04.5 接入原生文件选择、拖放、剪贴板与只读目录句柄递归上传，保留显式空目录及所选相对范围，展示私有暂存/原始分块/已接受任务进度，支持协作取消、部分失败明细与不误报的终态提示；文件夹句柄不可用时回退到 `webkitdirectory` 枚举。04.6 接入标准下载、每次询问/另选本机目录、右键另存、逐项覆盖/跳过、真实目录树与空目录下载；进度/速度/ETA、取消终态、断线禁止原因与同标签重连重试回到全局传输页，完成下载可按任务 ID 打开或在文件夹中定位，打开失败保留可见错误及定位退路。隐藏工具页保留同一任务状态，不等于跨进程恢复。04.7 增加单个远端文件的右键「用外部编辑器打开」、外部编辑中的文件表状态标记与会话操作区（覆盖远端/重新载入并确认、重试、结束编辑、再次清理）。详见 [04.1–04.7 证据与边界](stage04-status.md)。 |
| 外置编辑器（04.7 · EXT-01） | [external-editor.js](../src/host/external-editor.js)（复用 [external-editor-probe.js](../src/host/external-editor-probe.js) 的副本/启动/指纹/保存检测/清理原语与 [transfer-kernel.js](../src/host/transfer-kernel.js) 的 64 KiB 流式内核）、[api-remote.js](../src/host/api-remote.js) 的 `POST /editor/open`、`GET /editor/list`、`POST /editor/action`、[file-browser.js](../src/client/file-browser.js) 的入口/状态面板/确认框：经当前会话 SFTP 读入 `shelldock-editor-` 私有临时目录同名副本（≤2 MiB、合法 UTF-8、无 NUL），按 `editor.program`/`editor.arguments` 以 argv 列表、无 shell、detached 启动（留空＝Windows `notepad.exe` / macOS `open` / Linux `xdg-open`，模板不含 `{file}` 时把副本路径追加到末尾）；同连接归属（同标签）同远端路径复用现有会话，不二次启动；文件夹/多选/软链接与非普通文件在入口拒绝并说明原因。保存检测已由 LINK-03 的父目录监听、指纹复核和可配置防抖取代，回传前实时读取远端与基线比对，一致才写隐藏临时部件并发布覆盖原路径，成功后更新基线与时间并继续观察；仅 mtime 变化不触发。远端已变或已删进入冲突：不覆盖远端、不删本地副本，现按 LINK-04 先预览，再选择覆盖、重载或另存。回传失败具名 state，保留副本与会话，可能遗留的远端临时件须对账清理；重试前重新比对（已变转冲突）；断线时说明原因并禁用重试，同标签重连后按连接归属重绑定。结束编辑清理临时目录并如实报告 `removed` 或占用等原因，「再次清理」可重试；主窗隐藏、切换工具页或页面重挂载都不结束会话与外部编辑器进程。仅本次浏览目录期间新确认的回传会让对应文件的修改时间变色；手动刷新、切换目录或重新进入文件页即恢复原色。文件页保留等待保存、回传中、冲突、失败和待清理等提示；在「传输 → 外部编辑 · 当前连接」查看现有会话的最近同步记录、结束编辑、管理副本和备份。**不交付**内置编辑器、多标签、ShellDock 自己的未保存三选提示；隔离验证用 Node 脚本充当外部编辑器，未做真实记事本窗口的人工编辑保存，也未做最终 DSH Desktop 人工签收。 |
| 外置编辑器设置（Stage 05 · LINK-01 修订口径） | [local-files.js](../src/host/local-files.js) 新增 `isLocalProgram` / `listLocalPrograms`，[api.js](../src/host/api.js) 提供已认证 `GET /local-programs`：只列宿主目录与 Windows 普通 `.exe`（后缀不区分大小写）元数据，不读取/上传文件正文，不合格普通文件明确拒绝；不验证可执行文件格式或签名。[app.js](../src/client/app.js) 的“外部编辑器程序”行保留手填，并加“浏览…”“恢复默认”：“浏览…”打开[宿主程序选择器](../src/client/program-picker.js)，通过 `GET /local-program-locations` 独立加载盘符和常用位置。Windows 可从地址栏左侧下拉框切盘、点快捷盘符，或输入 `D:` 回车到根目录。即使旧宿主未提供盘符接口或只识别到一个盘，仍可手动选择其他盘符，未确认的盘符单独标注，访问成功后纳入本次浏览记录。支持刷新位置、前进/后退/上一级、按名称筛选当前列表、粘贴带双引号的 Windows 程序路径。路径错误时保留上一目录。选择只改草稿，恢复默认只清程序并保留 `editor.arguments`；保存后写入 SQLite 对下一次打开生效，不重启已开会话，Esc 只关选择器并归还焦点，包含 520px 窄屏适配。[external-editor.js](../src/host/external-editor.js) 将找不到程序、无权限/策略、不是程序、启动确认超时及未知启动错误映射为指回浏览/恢复默认的可理解提示，不泄露原始错误；失败仍清理临时目录、不建会话。设置说明、右键标题、打开/复用提示与会话面板均说明程序在运行 DSH 的宿主电脑而非浏览器设备，启动成功只表示交付副本并开始监看，不保证回传；未同步副本保留。**范围修订：**不实现预设、自动发现或平台禁用说明，不把原 LINK-01 预设条款记为通过；真实记事本人工保存与最终 DSH Desktop 签收未做。证据与边界见 [Stage 05 状态](stage05-status.md)。 |
| 受管工作副本与映射（Stage 05 · LINK-02） | [managed-workspace.js](../src/host/managed-workspace.js)、[storage.js](../src/host/storage.js)、[external-editor.js](../src/host/external-editor.js)、[api.js](../src/host/api.js)：默认在应用数据 `store.dir/workspaces` 保存受管副本；根带所有权标记并仅当前宿主用户可访问。以已保存连接内部 UUID 与规范化远端绝对路径确定性映射到独立槽，保存原路径、类型、符号链接原目标与解析目标；拒绝 `..`、盘符/UNC、NUL 与超长远端路径，Windows 保留名等不可表示本地基名采用确定性哈希名。新副本独占创建并校验，预置同名文件、指向外部的链接/联接点、外来槽或损坏/错误所有权不覆盖；校验上传或重新载入后更新 SQLite 基线，明确清除后仅标副本移除、保留映射；启动失败不删除已有脏副本，重开按 LINK-07 核对。 见 [LINK-02 验收](stage05-link02-acceptance.md)。 |
| 保存即回传（Stage 05 · LINK-03） | [监听器](../src/host/local-save-watcher.js)只检查已交接副本，兼容直接写入和临时文件改名。设置 → 传输 → 自动回传防抖（`editor.debounceMs`，默认 500 毫秒，范围 100–5000），对新映射生效。多标签共享同一映射的上传队列；若上传时再次保存，完成后只核对最新版本。提示“本地缺失”时请将文件保存回原位置，不会自动删除远端。见 [LINK-03 验收](stage05-link03-acceptance.md)。 |
| 冲突处理（Stage 05 · LINK-04） | 当远端内容变化、删除或链接改指时暂停回传。用「查看差异 / 处理冲突」比较双方与上次基线，确认覆盖前备份当前远端，重载前备份已保存的本地文件，另存副本不改远端或基线。请在重载后刷新外部编辑器，未落盘缓冲不在备份内。「定位备份」可在宿主电脑找到最近一份，独立文件保存在私有工作区 `conflicts/`，结束编辑不删除。见 [LINK-04 验收](stage05-link04-acceptance.md)。 |
| 断线与重试（Stage 05 · LINK-05） | 正在监看的文件断网后可继续保存。重连同一已保存连接，先核对远端：已收到就不再传，仍是旧版只补传最后一次保存，出现其他版本则暂停并提示冲突。只读或认证失败需处理后手动重试。结束未同步的编辑会保留受管副本和待上传记录；重开按内容核对，不恢复编辑器未保存的缓冲。见 [LINK-05 验收](stage05-link05-acceptance.md)。 |
| 安全回传与前版（Stage 05 · LINK-06） | 替换前将远端原件分块存入宿主私有 SQLite，校验完整 SHA-256。选择「另存远端前版」可取回独立文件，不覆盖受管副本或服务器。未确认的备份受保护，同步成功且无待办后保留最近一版。若检测到禁止入库的凭据或备份失败，会停止写入。见 [LINK-06 验收](stage05-link06-acceptance.md)。 |
| 同步详情与恢复（Stage 05 · LINK-07） | 查看连接、路径、代次及两侧摘要。「结束监视」保留受管副本，不关闭外部程序。异常退出后重开同一连接和文件，已收到就不重传，仍是旧版则恢复可重试的保存，有分歧先比较。「清除本地副本」只删登记文件及可回收备份；未同步还须确认放弃。见 [LINK-07 验收](stage05-link07-acceptance.md)。 |
| SFTP 与传输 | [transfers.js](../src/host/transfers.js)、[transfer-kernel.js](../src/host/transfer-kernel.js)、[tools.js](../src/client/tools.js)：上传与下载执行改为统一 64 KiB 流式分块内核，临时部件完成后发布，不再调用 `fastPut` / `fastGet`；旧 HTTP 适配只转到同一内核。覆盖替换同类同名文件，跳过保留旧文件，同名目录合并且保留目标专有内容，类型不符明确失败不替换；失败重试重新预检当前目标。队列可选 1/2/3/4 个并发、默认 2，保存即时生效，限制的是独立任务；单条多文件任务内按项顺序流式写。工具页保留队列读取、取消、带冲突重检的重试、跳过/失败计数及完成下载的保存入口；关闭确认会统计并停止目标会话的排队/运行传输，不影响其它会话。04.5 已将完整上传交互接入该内核：上传选择取消零传输，分块写入隐藏临时件并在关闭/发布前检查协作取消，取消不会误发布目标；权限拒绝等失败逐项展示，提交结果未知不冒充成功。04.6 已在同一内核交付下载完整形态与传输队列收口：新增默认目录/每次询问两项设置（04.7 又加入 `editor.program`、`editor.arguments`，LINK-03 加入 `editor.debounceMs`），保存位置在确认前不创建；私有暂存与发布边界同样保护本机目标，取消排队项不启动、取消活动下载不发布，失败/取消项在同标签重连后重试并重新预检。04.7 的外部编辑器回传复用同一内核：先把本地副本按 64 KiB 分块写入远端私有临时部件，再发布覆盖原路径，尽可能保留 mode 与属主，不新增并行分片或断点续传。工具页保留状态、进度与速度/ETA 跨隐藏恢复，不宣称跨重启磁盘恢复。 |
| 监控与诊断 | [monitor.js](../src/host/monitor.js)、[monitor-view.js](../src/client/monitor-view.js)、[api-remote.js](../src/host/api-remote.js)：**新建与导入连接的 exec 默认开启**，已存连接缺少有效授权时关闭。可在「连接编辑器 → exec 通道」按主机关闭，新建连接或重连生效。关闭不影响终端、SFTP 和保活。启用后提供真实 Linux /proc 采集的 CPU、内存、网络；远端进程、连接与快捷命令；非 Linux/不可用有降级提示。 |
| 存储管理 | [storage.js](../src/host/storage.js)、storage-secrets/sync-crypto、[api-storage.js](../src/host/api-storage.js)、[storage-view.js](../src/client/storage-view.js)：SQLite WAL/FULL、单一 schema 4（只接受同版本存档及备份）、VACUUM INTO 备份/校验/恢复、配额查询/设置与淘汰、秘密扫描/审计导出、整体密文信封。页头「更多操作 → 存储管理」打开独立对话框，不增加工具页；真实浏览器已验证键盘进入/退出；在重启后的真实 desktop 中由界面实际创建备份、校验所选备份且整体完整性通过（blobs 3 / backups 1）；恢复、真实长时间配额压力与掉电仍不宣称全签收。 |

**尚未交付的边界**：跨窗口迁移、终端内容查找和按主机的命令历史尚未交付。隧道页仍为占位；托管密钥库、代理认证、应用级托盘与退出编排不在当前交付范围（SET-05/3 明确不交付）。存储同步仅提供单次加密工具，未交付解密应用或网络同步流程。

### 外置编辑的覆盖边界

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
