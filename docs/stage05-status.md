# Stage 05 状态 — 修订范围已交付（LINK-01R、LINK-02–07）

**2026-12-28。** LINK-02–07 原始验收各 **3/3**（自动化），Stage 05 原始基线累计 **18/21**。[LINK-01R](#link-01r-逐条证据) 独立 6/6，不回填原始 LINK-01 的 3 条。全仓最终 DSH Desktop 成品签收仍为 **0/421**。

## 进度口径

- 原始 Stage 05 基线：LINK-01–07 每项 3 条，共 21。原始 LINK-01 的预设 POC 等旧要求经用户修订不再作为本轮交付，仍不宣称原 3 条通过；LINK-02–07 的原始 18 条有本页链接的实现与自动化证据。
- **LINK-01R：6/6** 是用户 2026-12-27 决定的独立验收口径，只记录实际交付，不增改[需求目录](requirements/catalog.json)，不计入原 21 条或 421 条成品签收。
- Stage 01–04 的已记录结果不变，见[分批计划](stage05-plan.md)。

## LINK-06 / LINK-07 各三条验收结果

- [LINK-06 验收记录](stage05-link06-acceptance.md)：同目录安全替换、属性与显式降级、私有前版备份及取回。
- [LINK-07 验收记录](stage05-link07-acceptance.md)：强退重开对账、断开保留、状态提示与清除确认。

`npm run build:client`、`npm run check` 通过。`npm test` 共 **386 项，385 通过、0 失败、1 项平台跳过**。新专项 30 项：内核 10、备份 5、编辑器服务 12（含 9 个真实子进程强退场景）、客户端逻辑 3。以下各节测试计数均为对应交付时的历史快照。

## LINK-05 原始三条验收结果

[LINK-05 验收记录](stage05-link05-acceptance.md)列出故障注入、SQLite 重开及实测边界。

`npm run build:client`、`npm run check` 通过。`npm test` 共 **356 项，355 通过、0 失败、1 项平台跳过**（Windows 不实测 POSIX 执行位）。其中 LINK-05 共 21 项：编辑器服务 12、工作区 4、连接 1、界面逻辑 4。

| 原始 AC | 结果与关键证据 |
| --- | --- |
| 1 · 中途断网 | 通过（自动化）。第二块写入或设置属性时中断，保留原件和本地修改，换标签重连只上传最后一次保存。 |
| 2 · 确认丢失 | 通过（自动化）。已发布不重写；旧基线可重传；第三个版本转 LINK-04。 |
| 3 · 不盲重试、保留待办 | 通过（自动化）。只读、认证及本地记录失败均暂停；关闭后原副本和 SQLite 待上传记录可查。 |

## LINK-04 原始三条验收结果

[LINK-04 验收记录](stage05-link04-acceptance.md)列出版本核对、冲突选择和验证边界。

| 原始 AC | 结果与关键证据 |
| --- | --- |
| 1 · 远端变化 | 通过（自动化）。外部进程改写、删除及模拟链接改指触发冲突；只改时间仍可上传。 |
| 2 · 覆盖、重载、另存 | 通过（自动化）。先备份被替换版本，另存不动远端或基线，重载不回传。 |
| 3 · 不确认不写、继续编辑与再变更 | 通过（服务与界面逻辑自动化）。令牌失效、备份期间再改及发布前竞态均停止覆盖。真实浏览器关闭和焦点操作待实测。 |

## LINK-03 原始三条验收结果

[LINK-03 验收记录](stage05-link03-acceptance.md)列出用例、实现和验证边界。

| 原始 AC | 结果与关键证据 |
| --- | --- |
| 1 · 直接保存、原子改名与防抖 | 通过（自动化）。连续保存只发布最终版本；仅改时间戳和同目录其他文件不发请求。 |
| 2 · 自写抑制与上传中多次保存 | 通过（自动化）。回填、重载无回传；阻塞首传后再保存两版，峰值一个上传，最终即使撤回到原文也能正确发布。 |
| 3 · 缺失与监听释放 | 通过（自动化）。等待替换、缺失提示、恢复和结束均不联动删除远端。共享副本只监听一次，最后一个标签结束时停止。 |

## LINK-02 原始三条验收结果

完整实现说明、样本与测试名称见 [LINK-02 验收证据](stage05-link02-acceptance.md)。

| 原始 AC | 结果与关键证据 |
| --- | --- |
| 1 · 两台不同身份连接同路径的本地路径、基线、上传目标不串；同主机同路径重开复用 | **通过（自动化）**。[外置编辑器服务测试](../test/external-editor.test.js) 以两个已保存连接 UUID、两套 FakeSftp 分别编辑保存，断言各自目标只收到各自新字节、各自 SQLite 基线更新，第三个标签同 A 复用 A 的槽与最新本地候选；[HTTP 路由测试](../test/editor-routes.test.js) 通过真实 `createApiHandler` 默认受管服务打开/保存/结束，核对私有文件、基线与只清副本。 |
| 2 · 遍历、绝对注入、UNC、Windows 保留名、超长 UTF-8 样本不越界且映射稳定 | **通过（自动化）**。[受管工作区测试](../test/managed-workspace.test.js) 验证危险/无效远端路径明确拒绝不落盘、合法路径规范化与原拼写/链接目标/解析目标保留、Windows 保留名/非法基名/长 UTF-8 本地名的确定性哈希替代及真实长名槽位于受管根内。 |
| 3 · 预置同名文件/外部链接不覆盖、不带出；仅当前用户可读写；日志无正文/密码 | **通过（自动化）**。同测试文件的真实 Windows ACL/文件系统测试覆盖预置普通文件、指向外部的 junction、外来/损坏所有权标记、权限保护失败、跨存档隔离、私有文件与根哈希；[外置编辑器服务测试](../test/external-editor.test.js) 的托管流程注入持久化错误并用含正文、凭据、原始错误、本地及根路径的样本核对 logger 警告不含敏感值。 |

### LINK-02 实现摘要

- [managed-workspace.js](../src/host/managed-workspace.js) 新增 `normalizeRemotePath`、`localFilenameFor`、`createManagedWorkspace`：默认应用数据根、所有权标记、仅当前用户目录 ACL/权限、按连接 UUID 隔离的哈希映射、符号链接元数据、独占/校验/复用受管副本、持久基线与副本释放。
- [storage.js](../src/host/storage.js) 新增 `workspace_mappings` 表与索引；只存映射与基线元数据，不存正文、凭据或私钥。[connections.js](../src/host/connections.js) 提供会话所属已保存连接的稳定 ID；[api.js](../src/host/api.js) 在正常有 SQLite 时默认创建并注入受管工作区，显式注入测试替身不覆盖。
- [external-editor.js](../src/host/external-editor.js) 默认打开走受管 `prepareCopy`；上传核验、重新载入后更新 SQLite 基线；结束清理成功后仅标副本移除而非删映射；启动失败保留已有脏副本，复用脏候选不自动上传，远端变化而本地候选不同报 `WORKSPACE_REMOTE_CHANGED` 并保留双方；敏感内容不进入托管警告日志。
- 本批不新增界面；浏览器 LINK-01 的验证仍是 2026-12-27 的独立证据，LINK-02 普通宿主/HTTP 集成由 Node 全套回归覆盖。

### LINK-02 验证记录（2026-12-28）

| 命令 | 最终结果 |
| --- | --- |
| `npm run check` | 通过；检查列表已加入受管工作区、其测试及 LINK-01 新增测试/浏览器脚本。 |
| `npm test` | **304 项，303 通过，0 失败，1 项平台跳过**；跳过是 Windows 的 POSIX 执行位实测，不涉及 LINK-02 的 Windows ACL 用例。包含新增受管工作区、外置编辑器服务/默认生产 API 与全量既有回归。 |
| `node --test test/managed-workspace.test.js test/external-editor.test.js test/editor-routes.test.js test/stage03-exec.test.js` | 定向回归通过；首次全量暴露的纯协议测试缺少 store 问题已在 API 入口修复并有全量结果支持。 |

## LINK-01R 逐条证据（2026-12-27）

| 编号 | 修订验收点 | 结果与证据 |
| --- | --- | --- |
| R1 | Windows 默认、手工程序与 argv 入口 | 通过源码核对与自动化。`editor.program` 默认空，Windows 落到 `notepad.exe`；手填字段、`editor.arguments` 默认 `{file}`、argv[0] 不经 shell 保留。[外置编辑器单测](../test/external-editor.test.js)、[路由测试](../test/editor-routes.test.js)、[浏览器设置回归](../test/browser/verify-stage01-settings.mjs)。未实际启动记事本人工保存。 |
| R2 | 只浏览宿主机、候选过滤与不合格拒绝 | 通过。`listLocalPrograms` 列目录及 Windows `.exe`（大小写不敏感），不返回正文；不合格普通文件 `PROGRAM_NOT_SUPPORTED`。认证 `/local-programs` 与 `/local-files` 原行为见[纯函数与列表测试](../test/local-programs.test.js)、[认证路由断言](../test/stage02-fixes.test.js)、[Chrome 选择器验证](../test/browser/verify-stage05-link01.mjs)。 |
| R3 | 草稿、恢复默认、保存与重开 | 通过。点击程序只填草稿，恢复默认只清程序保留参数；保存写 SQLite，重开设置保留，选择器对应目录预选完整路径；Esc 只关选择器并归还焦点。[Chrome 选择器验证](../test/browser/verify-stage05-link01.mjs)。 |
| R4 | 失败可理解、无泄露且可重选 | 通过。`externalEditorLaunchReason` 对 ENOENT、EACCES/EPERM、ENOTDIR/EISDIR、启动确认超时及未知启动错误给可理解原因并导向浏览/恢复默认，不拼接原始错误；失败为 502 `EDITOR_LAUNCH_FAILED`，清理新临时副本、不建会话。[本地程序与错误测试](../test/local-programs.test.js)、[外置编辑器单测](../test/external-editor.test.js)、[Chrome 选择器验证](../test/browser/verify-stage05-link01.mjs)。错误由注入/构造验证，未把占位 `.exe` 真正拉起。 |
| R5 | local 作用域、启动仅监看、副本保留可见 | 通过。设置说明、右键标题、打开/复用提示与会话面板常驻说明均指出宿主电脑运行而非浏览器设备；启动成功只交付副本并开始监看，不保证回传；未同步副本保留。[设置页](../src/client/app.js)、[文件浏览入口与面板](../src/client/file-browser.js) 及真实 Chrome 验证。 |
| R6 | 保存对下一次打开生效、现有会话不换程序 | 通过。单测切新设置后已开路径仍 `reused=true`、同会话/编辑器，启动数不变；另一路径下次打开才用新设置。SQLite 保存与重开由 Chrome 验证；两段证据分别覆盖生效边界与持久化。 |

### LINK-01R 验证与边界记录（2026-12-27）

- 构建 `npm run build:client` 和 `npm run check` 通过；`npm test` 为 290 项、289 通过、1 项跳过；`verify-stage05-link01.mjs`、`verify-stage01-settings.mjs` 与 `verify-stage04-file-browser.mjs`（`checks=353`）在隔离 Chrome 中通过。上述是 LINK-01 交付时计数，不替代后续各批全量结果。
- 未在真实 macOS/Linux 宿主做浏览/启动集成实测；POSIX 候选规则纯函数测试，NTFS 跳过执行位实测不计通过；不解析可执行文件内部格式或签名。真实记事本人工保存和最终 DSH Desktop 签收未做。

## 下一步与未签收边界

- LINK-08 现归[新版 Stage 09](roadmap.md)。本批 SFTP 故障为模拟注入，SQLite 和子进程强退为真实执行；没有重跑浏览器、读屏或生产 OpenSSH 验收。
- 本轮未做真实断网/重启掉电人工演练、跨宿主目录共享、真实记事本窗口人工编辑或最终 DSH Desktop 人工验收；Windows ACL 证据是本机真实权限测试，不替代所有远端文件系统属性场景。
