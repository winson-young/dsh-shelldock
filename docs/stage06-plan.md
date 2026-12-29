# Stage 06 · 我的驾驶舱 — 分批计划与交付记录

> **当前版本请看 [Stage 06 交付状态](stage06-status.md)（2026-12-29，Quiet Harbor 2.0）。** 下文按批次保留历史，不是现行操作说明。五落位、四套预设和手动停靠已由响应式布局替代；`Alt+Shift+R` 现切换服务器栏。标签 × 关闭整个会话，分屏 × 才只关本屏。分屏查找计数仍待补齐，旧测试结果不折算为当前 39 条原始 AC 全通过。

**计划建立：2026-12-28。** 范围依据[开发旅程](shelldock-journey.html)第六站与[原始需求目录](requirements/catalog.json)。原始需求目录不改。共 13 项 / 39 条 AC，按工作台、会话体验、语言与外观分三批实施；前半部分保留第一阶段的规划，后文按批次记录实际交付和验证边界。

## 第一批范围基线（历史）

| 批次 | 原始范围 | 交付要点（AC） | 当时状态 |
| --- | --- | --- | --- |
| WS-03 | 五落位重排 | 监控/会话可进左上、左下、右上、右下；工具可进终端下方、右上、右下；占用交换与被挤出块回退；一栏为空隐藏空栏和分隔条；右键菜单、布局页同一纯函数，拖拽也走同一入口 | 第一阶段已交付 |
| WS-04 | 布局预设与恢复默认 | 面板在下、会话列表在上、面板在右（默认）、监控在右；只匹配者 `aria-pressed=true`；预设只改落位不改尺寸；恢复默认恢复位置、栏宽与比例；每块有位置下拉框 | 第一阶段已交付 |
| WS-05 | 工具面板收起/展开 | 标签行箭头、右键菜单、快捷键收起；只保留标签行，终端占剩余高度；点标签或监控里的“进程/网络”展开并选中；收起状态与恢复高度写入本机 SQLite；放大、全屏不丢控制入口 | 第一阶段已交付 |
| WS-06 | 工具停靠右侧与隐藏 | 标签行右键在“移到右侧/移到底部”切换；默认自适应，手动调宽后优先保持右栏宽度；标签横向滚动；隐藏右栏显示可点击窄条，可展开右栏或直接打开某个工具页；重启保留停靠侧、宽度、选中页与隐藏状态 | 第一阶段已交付 |
| WS-08 | 面板放大与终端全屏 | 标签行“放大面板/还原面板”占满右侧内容区并隐藏终端，按会话保留、重启不保留；全屏快捷键只显示终端；从命令页“放入命令输入框”先退出放大/全屏再填入不发送并聚焦 | 第一阶段已交付 |

边界：WS-07 的终端≥300、底部工具区≥420、右栏各模式独立下限、窗口变窄优先缩右栏、尺寸跟栏位走、分隔条拖动/方向键/双击复位与 SQLite 持久化不得回归。TERM-03/CMD 只做上述最小闭环，不扩展为独立命令面板或复杂窗口管理。

## 旧版布局模型（WS-03/04/06，已替换）

- **三列模型**：左列两个槽 `lt`（终端左上）、`lb`（终端左下）；主列固定顶部为终端、下方为 `bottom`（终端下方）；右停靠列两个槽 `rt`（终端右上）、`rb`（终端右下）。默认 `slots={monitor:'lt',sessions:'lb',tools:'rt'}`，中央终端占满整列高度。
- **合法落位**：监控、会话 `['lt','lb','rt','rb']`；工具 `['bottom','rt','rb']`。纯函数 `moveBlock(layout, block, target)` 拒绝非法落点；目标为空则移动；被占时占位块能回源槽则交换，否则被挤出块去 `lt,lb,rt,rb,bottom` 扫描序中首个合法空位；无空位拒绝。它只改 `slots`，不碰尺寸、收起/放大状态。
- **预设**：仅改 `slots`：面板在下（原功能蓝本默认） `{monitor:'lt',sessions:'lb',tools:'bottom'}`；会话列表在上 `{sessions:'lt',monitor:'lb',tools:'bottom'}`；面板在右（新默认） `{monitor:'lt',sessions:'lb',tools:'rt'}`；监控在右 `{sessions:'lt',monitor:'rt',tools:'bottom'}`。
- **持久状态**：`slots`、`toolsCollapsed`、`toolsSavedHeight`、`toolsDockWidth`（`null` 表示自动宽度）、`dockHidden` 加入 SQLite 布局记录（并保留旧 5 键兼容旧存档）。面板放大按会话只存内存，重启清空；收起/隐藏/停靠写 SQLite，不进同步。
- **栏宽**：默认从工作区扣除左栏与分隔条后，将剩余宽度的约 43% 分给工具栏，取整到 10 DIP，目标范围为 460–830 DIP。手动调整后记住指定宽度，双击分隔条恢复自动。空间不足时优先保留终端 300 DIP 与当前工具的最小宽度，再窄则堆叠。

## 首版分批交付与当时的实现落点

### 批次 6.1 布局底座与五落位（WS-03）
- 源码落点：[app.js](../src/client/app.js) 的 `SLOT_IDS`/`BLOCK_SLOTS`/`DEFAULT_SLOTS`/`normalizeSlots`/`moveBlock`/`solveLayout`/`applyMove`/`applySlots`；[storage.js](../src/host/storage.js) 的 `DEFAULT_LAYOUT` 与 `validateLayout`。
- 渲染：默认左列监控和会话、中列终端、右列工具，底部布局仍可通过预设切回；新右停靠列带独立分隔条与宽度；空列连同分隔条一起隐藏；窄屏继续上下堆叠并显示 `sep-columns-stacked`。
- 入口：右键面板落位菜单、布局页每块位置下拉框、面板头部 HTML5 拖拽到已占用合法区域（高亮/拒绝非法），三者统一走 `moveBlock`。

### 批次 6.2 预设、恢复默认与布局页（WS-04）
- 源码落点：[app.js](../src/client/app.js) 的 `LAYOUT_PRESETS`/`matchPreset` 与顶栏下的 `#sd-layout-panel`。布局与键盘帮助互斥，点击外部关闭，Esc 关闭并将焦点还给触发按钮。
- 预设按钮显示 `aria-pressed`；下拉框按合法落位生成；恢复默认重置 `slots`、尺寸和隐藏/收起等布局字段，重新启动仍一致。

### 批次 6.3 收起、右停靠、隐藏与恢复（WS-05/06）
- 源码落点：[app.js](../src/client/app.js) 的 `toggleToolsCollapsed`、`openTool`、`selectTool`、标签行折叠按钮、`隐藏右栏`/`.sd-dock-strip`、`sep-dock`；[monitor-view.js](../src/client/monitor-view.js) 的 `onJump` 进程/网络入口；[polish.css](../src/client/polish.css) 新布局样式。
- 收起只保留标签行，主列行模板回到终端占满；展开与跨区跳转恢复 `toolsCollapsed:false` 和原 `activeTool`；`toolsSavedHeight` 记录收起前工具区高度。
- 隐藏右停靠列后最右显示约 40px 窄条，点击窄条显示右侧栏（保留停靠侧、宽度、选中页与隐藏状态）；监控里的“查看进程/查看网络”可跨区打开具体页并恢复右栏；标签行右键可在终端右上、右下、终端下方之间切换；快捷键 `Alt+Shift+T` 收起/展开、`Alt+Shift+R` 显示/隐藏右栏。

### 批次 6.4 面板放大、终端全屏与命令放入（WS-08）
- 源码落点：[app.js](../src/client/app.js) 的 `maxByTab`（按 `activeTab` 或空白页键）、`terminalFullscreen`、`tools-maximize`、全屏渲染分支；[tools.js](../src/client/tools.js) 的命令行“放入命令输入框”；[terminal-view.js](../src/client/terminal-view.js) 的 `commandInsert` 草稿填入与聚焦；[polish.css](../src/client/polish.css) 全屏/最大化样式。
- `放大面板/还原面板` 占满右侧内容区并隐藏终端，切会话保留、重启清空；`Ctrl/Cmd+Shift+Enter` 全屏只显示终端，空页/断开/无 shell 时 Esc 退出，连接中 Esc 交给终端。
- 命令页“放入命令输入框”先退出全屏与放大，再填入单行命令文本（不自动发送）并聚焦命令输入框。

## 首版验收与证据（当时的脚本与覆盖范围）

- 单元测试：[test/stage06-workbench.test.js](../test/stage06-workbench.test.js) 覆盖落位合法性、交换/回退/拒绝、预设匹配、从默认/停靠/隐藏/窄屏几何推导、新布局字段校验与旧 5 键存档兼容；更新受新默认字段影响的既有布局断言。
- 浏览器验证：[test/browser/verify-stage06-workbench.mjs](../test/browser/verify-stage06-workbench.mjs) 覆盖 WS-03/04/05/06/08 的落位、预设、收起与跨区跳转、停靠/隐藏/恢复、按会话放大与命令放入、重启持久化；已加入 [test/browser/run.mjs](../test/browser/run.mjs)。
- 回归：`npm run build:client && npm run check && npm test`；再跑 `verify.mjs`、`verify-stage01-accessibility.mjs` 与 `verify-stage03-extensions.mjs`。WS-07 已交付数值与分隔条语义保持；旧 `面板顺序` 按钮保留兼容映射（左侧映射到会话/监控上下交换；右侧映射工具在右栏与底部之间切换）。
- 构建纪律：只改 `src/client/*` 与宿主源码，`client.js` 必须由 `scripts/build-client.mjs` 生成，不手改。

## 默认布局调整（2026-12-28）

- 新安装、未改动的初始记录和“全部恢复默认”使用[右停靠三栏](images/workbench.png)。保留已保存的落位和固定宽度，旧版五字段布局仍按底部工具区读取。
- [布局与尺寸](images/layout.png) 改为相对顶栏右对齐。隔离宿主与回环 SSH 验证：工作区宽 1920 时左栏 280、终端 918、右栏 690；窄屏弹层可滚动；手动设为 702 后重载和放宽窗口仍保留，双击后恢复自动。
- 本次 `npm run check` 和 `npm test` 通过：412 项，411 通过，1 跳过。下方是首次交付时的记录。

## 第一阶段首次交付记录（2026-12-28）

- **交付范围**：第一阶段的 WS-03、WS-04、WS-05、WS-06、WS-08 全部实现并完成浏览器验收；SES-04/05/09/10/11/12 与 SET-02/03 未包含在本批次。
- **主要改动**：
  - [src/client/app.js](../src/client/app.js)：三列布局模型、`moveBlock`、四预设、`solveLayout`、布局页位置下拉与拖拽落位、工具收起与高度备份、右停靠/隐藏窄条、按会话最大化、终端全屏与命令草稿接入、右键菜单和快捷键。
  - [src/client/tools.js](../src/client/tools.js) / [src/client/monitor-view.js](../src/client/monitor-view.js) / [src/client/terminal-view.js](../src/client/terminal-view.js)：命令页“放入命令输入框”、监控跨区跳转、终端草稿填入与离线只读输入框。
  - [src/client/polish.css](../src/client/polish.css)：拖拽高亮、标签行横向滚动、收起/最大化/全屏、右栏窄条与布局页样式。
  - [src/host/storage.js](../src/host/storage.js)：新布局字段校验与旧存档兼容；[client.js](../client.js) 由 `npm run build:client` 重新生成。
  - 更新 `test/storage-legacy.test.js`、`test/storage-set10.test.js` 对新增布局字段合并断言；旧存档原始 JSON 不改写。
- **构建与单元测试**：`npm run build:client && npm run check && npm test` 退出码 0；`npm test` 共 411 项，410 通过，1 跳过，0 失败。
- **浏览器验收**：`node test/browser/verify-stage06-workbench.mjs` 退出码 0，23 组通过，输出 `BROWSER_STAGE06_WORKBENCH_OK 23 groups (isolated host-contract emulation; no real DSH profile or SSH session)`；覆盖默认三列、四预设/自定义/恢复默认持久化、全部合法与非法落位、占用交换/首空位挤出、空列无空白分隔条、右键菜单与下拉一致、拖拽高亮与非法拒绝、工具收起/高度恢复/点击标签与监控跳转、右键与快捷键收起、右栏默认 460 与缩放优先压终端、隐藏窄条与网络恢复、重启保留停靠宽/选中页/隐藏状态、按会话放大/全屏/命令放入与重启清空、未连接会话仍可操作。
- **既有回归**：`verify.mjs` 通过（`BROWSER_HARNESS_OK`）；`verify-stage01-accessibility.mjs` 通过（9/9 groups、321 assertions、`BROWSER_STAGE01_ACCESSIBILITY_OK`）；`verify-stage01-settings.mjs` 通过（`BROWSER_STAGE01_SETTINGS_OK`）。`verify.mjs` 与无障碍脚本是在最终构建后重跑。
- **既有测试边界（非本批次范围）**：`verify-tideglass-visual.mjs` 在设置“传输”组断言 6 个控件，而基线 `HEAD` 的 `SETTINGS_META` 已有 7 个 transfer 分组设置项，属既有陈旧断言；`verify-stage01-scope.mjs` 单跑时布局滑块/键盘/重置与双 SSH 会话/分屏段均通过，随后超时在真实 SFTP WRITE 夹具（`first upload running and holding a real SFTP WRITE`）；`verify-stage03-extensions.mjs` 超时在 SFTP 上传记录 `done` 夹具，尚未到旧面板顺序断言；`verify-stage02-jump.mjs` 存在基线已不匹配的旧文案断言。以上未阻塞本阶段交付，后续单独清理既有测试。`test/browser/run.mjs` 已接入 Stage06 脚本，但整套 `run.mjs` 当前仍会被上述既有脚本的陈旧/环境问题阻断，需按脚本单独验证。

## 会话日常体验交付记录（2026-12-28）

- **交付范围**：Stage 06 第一块的会话日常体验条目 SES-04、SES-05、SES-09、SES-10、SES-11、SES-12 全部实现并完成真实浏览器验收；SET-02/03 未包含在本批次。
- **主要改动**：
  - [src/client/app.js](../src/client/app.js)：会话标签就地重命名（F2/双击/右键）与恢复原名、文档标题跟随、快速搜索包含会话；标签空白区右键“关闭全部”，有活动 SSH 会话时汇总确认一次、取消不动任何会话、不退出应用；每个会话引入分屏面板树（`paneLayout`/`activePaneId`/`paneCaches`），右/下拆分、焦点蓝框与其余略暗、点击分屏聚焦、放大还原、分隔条拖动/双击平分/键盘/平均分配、把手拖到另一分屏四向高亮重排与 Esc 取消、关闭标签先关焦点分屏、Shell 退出只关该分屏并移交焦点；重连按原布局为每个分屏开新 Shell；命令“全部会话”与终端参数冻结（沿用首分屏的终端类型/编码/按键，重连时按当前设置重新捕获）。
  - [src/client/terminal-view.js](../src/client/terminal-view.js) / [src/client/terminal-core.js](../src/client/terminal-core.js)：每分屏缓存独立画面与通道；重连历史保留（旧主屏与滚动历史在上、新提示符在下，备用屏不迁移）；服务器拒绝打开通道时保留原分屏、仅提示原因并可重试；OSC 7 目录回报；终端创建参数使用会话冻结值。
  - [src/client/tools.js](../src/client/tools.js) / [src/client/file-browser.js](../src/client/file-browser.js)：命令栏、命令页与“放入命令输入框”绑定焦点分屏；“全部会话”向每个已连接会话的焦点分屏各发送一次；文件面板控制器按分屏隔离并跟随焦点分屏目录；传输/外部编辑器会话显示所属会话名。
  - [src/host/terminal.js](../src/host/terminal.js) / [src/host/api-remote.js](../src/host/api-remote.js)：通道打开失败原因（`channel-open-failed` / `CHANNEL_OPEN_FAILED`）透传到快照与关闭帧；`/commands/run` 支持可选 `terminalId` 路由到指定分屏，`/terminal/snapshot` 关闭时附 `closeDetail`，`/terminal/create` 对同步关闭的终端合并关闭详情。
  - [src/client/polish.css](../src/client/polish.css)：重命名输入框、分屏/分隔条/落点高亮/拖拽预览/最大化隐藏、分屏计数与会话名等样式；[client.js](../client.js) 由 `npm run build:client` 重新生成。
- **构建与单元测试**：`npm run build:client && npm run check` 退出码 0；`npm test` 共 418 项，416 通过，1 跳过，1 失败，唯一失败为 `test/dsh-compatibility.test.js` 因本机 `node_modules` 缺 `semver`（`ERR_MODULE_NOT_FOUND`），与本块改动无关；新增 `test/stage06-sessions.test.js` 6/6 通过；更新 `test/terminal-core.test.js` 的重连历史导入断言。
- **浏览器验收**：`node test/browser/verify-stage06-sessions.mjs` 退出码 0，依次通过 SES-04 重命名/恢复原名/搜索/标题、SES-05 关闭全部（汇总确认、取消、无确认设置）、SES-09 重连保留历史与失败保留旧画面、SES-10 右/下分屏与独立 Shell、焦点样式与切换、放大还原、焦点优先关闭、Shell 退出、拒绝通道与重试、重连每分屏独立 Shell 与历史、分屏继承终端参数与重连刷新、SES-11 分隔条最小尺寸/双击/键盘/平均分配、拖放四向重排/Esc/选字、SES-12 焦点分屏命令/全部会话/命令输入框/文件面板目录，输出 `PASS stage06-sessions part 2` 与 `NO PAGE ERRORS`；脚本已加入 [test/browser/run.mjs](../test/browser/run.mjs)。
- **既有回归**：`verify-stage06-workbench.mjs` 退出码 0（24 组）；`verify-stage03-extensions.mjs` 退出码 0（8 项 PASS，输出 `BROWSER_STAGE03_EXTENSIONS_OK`）。后者为适配 Stage 06 已重做的布局 UI 与 SFTP 夹具做了更新：重命名断言改用 `.sd-tab-rename-input`、夹具补充 SFTP `RENAME` 处理并使用唯一上传名、上传/下载记录按现行字段断言，旧面板顺序与 WS-07 布局段不再重复旧 UI 断言（详细布局行为由 `verify-stage06-workbench.mjs` 覆盖）。
- **已知边界（非本批次范围）**：SES-12 的查找栏、历史、智能体标记在本仓库尚无实现，未伪造入口；主机级私有终端覆盖（HostEditor 的 terminal 项）客户端仍未消费，属主机配置条目；`test/browser/run.mjs` 整套仍会被其它既有脚本的陈旧/环境问题阻断，需按脚本单独验证。

## 第三阶段交付记录：语言与外观（2026-12-29）

- **SET-02**：选项中心 → 通用 → 界面语言，提供跟随系统（默认）、English、简体中文。按浏览器报告的语言识别中文，其余回退英文；监听 `languagechange`。工作台、设置、连接编辑器、文件与传输、工具、弹窗、标题和无障碍名称使用同一语言。仅翻译自有消息，保留主机名、路径、命令、终端输出和服务器原始详情。
- **SET-03**：外观默认跟随 `prefers-color-scheme`，也可固定浅色或深色。终端 → 配色跟随界面外观默认关闭；打开后只切换渲染用的默认色、命名 ANSI 色、选区和光标，不写回主题 ID 或自定义色，不重建会话。显式 RGB 和索引色保留。
- **保存与同步**：三个设置共用现有 SQLite 版本控制、跨窗口广播和重新聚焦时的读取逻辑。仅缓存语言与外观模式用于首屏显示。各窗口只提交改过的字段，不覆盖其他窗口刚保存的偏好。
- **构建和回归**：`npm run build:client`、`npm run check` 通过。`npm test` 共 431 项，430 通过、0 失败；Windows 跳过 1 项 POSIX 执行位测试。新增 [显示偏好测试](../test/stage06-display.test.js)、[终端主题测试](../test/stage06-terminal-theme.test.js)、[宿主消息测试](../test/stage06-host-messages.test.js)。现有中文浏览器脚本显式固定中文和深色基线；[会话脚本](../test/browser/verify-stage06-sessions.mjs) 增补切换断言。
- **隔离浏览器实测**：打包客户端 + 仓库插槽夹具 + 临时 SQLite + 本机回环 SSH。两个页面跟随亮→暗→亮、固定浅色不受系统暗色影响；重开恢复英文与浅色；模拟德语回退英文。六个工具页空态、连接编辑器已有校验错误中英往返、跨窗口设置草稿合并均通过。两个分屏在切换时保留终端 ID、屏幕节点、输入焦点和命令选区；新分屏继承浅色，关闭跟随后恢复原深色渐变。焦点与非焦点分屏透明度分别为 1 和 0.8。
- **验证边界**：未运行整套 `npm run test:browser`，未安装到真实 DSH 配置。宿主控制的原生标题栏、菜单、外部程序及侧栏标签刷新频率不由插件决定；侧栏在宿主重新读取插槽标签时更新。
