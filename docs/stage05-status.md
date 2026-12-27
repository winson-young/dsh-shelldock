# Stage 05 状态 — LINK-01 修订口径已实现，同步链路待做

**2026-12-27 · LINK-01R 6/6 项独立验收已在源码、自动化及隔离真实 Chrome 中通过。LINK-02–07 未实现。** 本轮按用户修订取消编辑器预设要求，原始 Stage 05 的 21 条基线没有被改写，也没有把修订结果回填为原始 AC 通过。全仓最终 DSH Desktop 成品签收仍为 **0/421**。

## 进度口径

- 原始 Stage 05：LINK-01–07 共 7 项 / 21 条。按原始条目 **0/21** 记；LINK-01 的预设 POC 等旧要求经用户修订不再作为本轮交付，亦不宣称原 3 条逐条通过。
- 本轮新增独立验收口径 **LINK-01R：6/6**。它记录用户 2026-12-27 的决定与实际证据，不增改[需求目录](requirements/catalog.json)，不计入原 21 条，也不计入 421 条成品签收。
- LINK-02–07 共 6 项 / 18 条仍为 planned，没有持久化映射、自动监看上传、冲突三路、离线重试、备份或崩溃恢复的新增实现。Stage 01–04 的已记录结果不变，见[阶段计划与修订口径](stage05-plan.md)。

## LINK-01R 逐条证据

| 编号 | 修订验收点 | 结果与证据 |
| --- | --- | --- |
| R1 | Windows 默认、手工程序与 argv 入口 | 通过源码核对与自动化。`editor.program` 默认空，Windows 仍落到 `notepad.exe`；手填字段、`editor.arguments` 默认 `{file}`、程序直接作为 argv[0] 不经 shell 的既有行为保留。[外置编辑器单测](../test/external-editor.test.js)、[路由测试](../test/editor-routes.test.js)、[浏览器设置回归](../test/browser/verify-stage01-settings.mjs)。未实际启动记事本做人工保存。 |
| R2 | 只浏览宿主机、候选过滤与不合格拒绝 | 通过。`listLocalPrograms` 列目录及 Windows `.exe`（大小写不敏感），不返回正文；指向不合格普通文件报 `PROGRAM_NOT_SUPPORTED`。生产 API 的 `/local-programs` 经认证，保持原 `/local-files` 行为。[纯函数与列表测试](../test/local-programs.test.js)、[认证路由断言](../test/stage02-fixes.test.js)、[Chrome 选择器验证](../test/browser/verify-stage05-link01.mjs)。 |
| R3 | 草稿、恢复默认、保存与重开 | 通过。点击程序只填草稿，不自动保存；恢复默认只清程序并保留参数；保存后 SQLite 持久，关闭重开设置仍保留，选择器再开能在对应目录预选完整程序路径；Esc 只关选择器并把焦点还给“浏览…”。[Chrome 选择器验证](../test/browser/verify-stage05-link01.mjs)。 |
| R4 | 失败可理解、无泄露且可重选 | 通过。`externalEditorLaunchReason` 对 ENOENT、EACCES/EPERM、ENOTDIR/EISDIR、启动确认超时及未知启动错误给出可理解原因，并导向“浏览…”或“恢复默认”；不拼接原始底层错误。启动失败仍为 502 `EDITOR_LAUNCH_FAILED`，清理临时目录、不建会话。浏览器脚本验证无效 `.txt` 路径的拒绝/错误及改选有效 `.exe` 后恢复。[本地程序与错误测试](../test/local-programs.test.js)、[外置编辑器单测](../test/external-editor.test.js)。错误映射由注入/构造的启动错误验证，未把浏览到的假 `.exe` 真正拉起。 |
| R5 | local 作用域、启动仅监看、副本保留可见 | 通过。设置说明、右键入口标题、打开/复用 toast 与会话面板常驻说明均指出程序在运行 DSH 的宿主电脑而非浏览器设备；启动成功只表示交付副本并开始监看，不保证上传成功，离线/冲突/失败等未同步副本保留。见 [设置页](../src/client/app.js)、[文件浏览入口与面板](../src/client/file-browser.js) 及两份真实 Chrome 验证中的新增断言。 |
| R6 | 保存对下一次打开生效、现有会话不换程序 | 通过。[外置编辑器单测](../test/external-editor.test.js) 加强为：内存设置切到新程序后，仍开着的同路径会话 `reused=true`、会话 ID/编辑器不变、启动次数仍为 1；下一次打开另一路径才采用新设置。SQLite 保存与重开由 [Chrome 选择器验证](../test/browser/verify-stage05-link01.mjs) 覆盖。两段证据分别验证持久化与生效边界，未声称真实记事本人工编辑。 |

## 实现摘要

- 宿主浏览：[local-files.js](../src/host/local-files.js) 新增 `isLocalProgram`、`listLocalPrograms`，[api.js](../src/host/api.js) 新增已认证 `GET /local-programs`。Windows 只列普通 `.exe` 文件；POSIX 规则为普通文件且有执行位。列表最多 500 项，超出有 `truncated` 提示。只按文件名/执行位筛选，不验证 PE/ELF、签名或是否可实际运行；实际启动失败走可理解错误。
- 设置页：[app.js](../src/client/app.js) 新增宿主程序选择器与程序草稿操作；[polish.css](../src/client/polish.css) 增加行布局、状态、选择器与 520px 窄屏适配。取消/Esc 不改草稿，不自动保存，不修改已开会话。
- 启动错误：[external-editor.js](../src/host/external-editor.js) 新增 `externalEditorLaunchReason`，拒绝文案指回“选项中心 → 传输 → 外部编辑器程序”的浏览/恢复默认；维护临时目录清理与不留待上传语义。
- 语义提示：[file-browser.js](../src/client/file-browser.js)、[file-browser.css](../src/client/file-browser.css) 补清宿主机作用域、启动只开始监看、副本保留；未改现有编辑状态机与既有失败恢复行为。

## 本轮验证记录（2026-12-27）

| 命令 | 结果 |
| --- | --- |
| `npm run build:client` | 通过，重新生成 `client.js`。 |
| `npm run check` | 通过。 |
| `npm test` | tests 290，pass 289，fail 0，skipped 1。跳过项是 Windows 上不保留 POSIX 执行位的实测用例；同逻辑另有平台无关过滤测试。 |
| `node --test test/external-editor.test.js test/local-programs.test.js test/stage02-fixes.test.js test/external-editor-probe.test.js test/editor-routes.test.js` | tests 59，pass 58，fail 0，skipped 1。包含新增程序列表/启动错误/下一打开与现有会话断言。 |
| `node test/browser/verify-stage05-link01.mjs` | 通过，真实系统 Chrome + 生产 API + 临时 SQLite；默认、宿主筛选、草稿、恢复默认、无效路径拒绝/恢复、保存重开、Esc 焦点与 520×760 布局。 |
| `node test/browser/verify-stage01-settings.mjs` | 通过，原有设置基线无回归（真实 Chrome、生产 API、SQLite）。 |
| `node test/browser/verify-stage04-file-browser.mjs` | 通过，`checks=353`（原 350 加本轮 3 项入口/提示/面板作用域断言）。 |

## 未做的实测与后续

- 未由人工在最终 DSH Desktop 里用真实 Windows 记事本打开、编辑、保存并签收；本轮新增浏览器脚本用占位 `.exe` 验证宿主列举与设置界面，不实际启动该占位程序。04.7 的启动链路已有注入 launcher/Node 脚本与真实 Chrome 的自动化证据，不替代人工记事本验收。
- 未在真实 macOS/Linux 宿主做浏览与启动集成实测；POSIX 候选规则通过纯函数测试，NTFS 上跳过的执行位实测不计通过。
- 浏览与选择不解析/验证可执行文件内部格式，不提供预设清单、自动发现或平台禁用说明；这是用户修订后的范围，不是原 LINK-01 预设条款通过。
- LINK-02–07 仍未开始实现：当前外置编辑仍使用临时副本和进程内会话，并不具备 Stage 05 要求的受管映射、自动回传、冲突三路、离线重试、私有备份或崩溃恢复。下一步从 LINK-02 开始前，应沿用[计划](stage05-plan.md)的原始约束逐项确认。
