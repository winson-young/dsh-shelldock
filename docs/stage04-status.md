# Stage 04.1 · SFTP 双栏文件浏览与地址栏交付状态

**2026-12-25。** 本文只核对 [Stage 04 修订计划](stage04-plan.md) 的 **04.1 = FILE-01**，以原始 [catalog.json](requirements/catalog.json) 中该需求 3 条 AC 为验收口径。结论：**FILE-01 3/3 条原始 AC 已完成源码、自动化与隔离真实浏览器验证。** 这是需求级、隔离验收，不是全仓 421 条 AC 的成品签收。

## 交付范围与边界

- Stage 04 修订范围为 10 项 / 30 条原始 AC；本批仅交付 FILE-01 的 1 项 / 3 条，累计 **3/30**。原 EDIT-01、EDIT-07 的 6 条仍挂起，不计通过；全仓 139 项 / 421 条原基线不变。
- 只交付「文件」工具页的双栏 SFTP 浏览、目录树、文件表选择/键盘焦点和地址栏。**不含 FILE-02 的交互排序与筛选、FILE-06/08 的增改名/删除、上传下载内核替换、冲突决策、外置编辑器或 04.0 技术探针。** 后端为稳定展示按目录优先排列目录项；没有排序控件、搜索/筛选栏或对应交互验收。
- 这是 Chrome 隔离验收，不是用户在最终真实 DSH Desktop 的人工复测；未重跑整个 Chrome 历史套件。Stage 01–03 约定范围 81/81 不变，全仓 421 条 AC 全量真实 desktop 成品签收仍为 0/421。

## 原始 AC 逐条核对

| 原始 AC | 已实现的可观察行为 | 验收证据 |
| --- | --- | --- |
| **FILE-01 / AC1**：能进入 `/`、带空格/中文路径和相对路径 `../x`；目录树与文件表始终指向同一当前目录。 | 文件页左树右表，默认从当前会话 HOME 进入；路径输入可粘贴/回车，接受绝对、带空格和中文的 canonical 路径及相对当前目录的 `../x`。两侧表格/树统一由当前目录快照生成；文件表支持单选、多选和键盘焦点，目录树只列目录、按需展开/折叠。空目录、加载时清旧状态、无权限、不存在、非目录、路径非法、SFTP 不可用均明确显示，不把失败伪装成空列表。 | [file-browser.test.js](../test/file-browser.test.js)：路径规范化、树/表共享 canonical path、选择/键盘/竞态与后端 API 正常/错误映射共 7 项通过。[真实浏览器脚本](../test/browser/verify-stage04-file-browser.mjs) 44 项检查覆盖 HOME、`/`、`../相对路径`、中文/空格目录、读目录权限拒绝、不存在/非目录、空目录、加载延迟清旧表、展开折叠、上下级导航。 |
| **FILE-01 / AC2**：在路径与面包屑间切换后，新开及现有文件页样式一致、导航行为等价，窄栏不丢可返上级入口。 | 选项中心 `general.addressBarStyle` 为全体会话共用、即时生效并保存；默认 `path`，可切 `breadcrumb`。路径模式保留输入和回车提交；面包屑模式点击保留路径跳转，包含根、当前与祖先。窄宽度把放不下的祖先收进仍可操作的省略号菜单，所有祖先仍可达。铅笔或双击空白进入当前 canonical 路径编辑，Enter 提交、Esc 取消。切回已有会话或另开新会话沿用已保存样式。 | [settings.test.js](../test/settings.test.js) 验证新设置的默认、枚举与保存；[file-browser.test.js](../test/file-browser.test.js) 在 2000/340/105/20px 实际宽度验证可见项与溢出祖先不丢；浏览器脚本验证真实选项切换/保存、持久样式、面包屑菜单跳转、铅笔和双击编辑、Esc 取消及窄栏折叠。 |
| **FILE-01 / AC3**：切换会话后再回来保留各自目录；断线/重连或无 SFTP 能力时不误显示旧目录为实时成功结果。 | 文件浏览控制器及缓存按 `sessionId` 隔离；切换标签不改另一会话目录，回来保留各会话各自当前目录。连接不处于 `connected` 时显示明确占位，清空旧树、旧表与选择；失效会话的迟到成功响应不得复活旧目录。重连使用新会话/新 SFTP 能力，不继承断线会话旧结果；无会话、连接失效或 SFTP 不可用返回结构化错误并明确提示。文件页只在「文件」工具激活时操作所属会话。 | [file-browser.test.js](../test/file-browser.test.js) 验证双控制器独立、注册表按会话失效、迟到响应丢弃、未连接与 SFTP 通道失败/不可用映射；浏览器脚本建立两主机两会话并切回核对独立目录，服务端断开第一会话经 SSE 后验证只隐藏失效会话的旧目录/树，第二会话及目录仍可用。 |

## 实现落点

- **界面与状态**：[file-browser.js](../src/client/file-browser.js) 提供远程路径语法、面包屑压缩、会话控制器/注册表、文件浏览器 React 组件、目录树/表格/状态占位；[file-browser.css](../src/client/file-browser.css) 提供双栏布局、窄栏适配及状态样式。
- **接线与偏好**：[ext.js](../src/client/ext.js) 注册样式与构建入口；[app.js](../src/client/app.js) 同步设置元数据、[tools.js](../src/client/tools.js) 在文件工具中挂载；[settings.js](../src/shared/settings.js) 新增全体会话共用的 `general.addressBarStyle`（默认 `path`，可选 `breadcrumb`，即时应用）。设置项现为 14 项 / 5 组。
- **服务端**：[api-remote.js](../src/host/api-remote.js) 的 `GET /files/list` 在所属已连接 SSH 会话的 SFTP 上解析 canonical 真实路径、读取目录、解析符号链接目标，返回路径、父路径及目录优先的条目；连接/权限/非目录/缺失/通道不可用映射明确 HTTP 状态与错误码，并关闭 SFTP 通道。该查询不是 exec，不因主机关闭监控 exec 而停用。
- **隔离验收**：[verify-stage04-file-browser.mjs](../test/browser/verify-stage04-file-browser.mjs) 用临时数据目录、生产客户端构建和回环 SSH/SFTP 夹具驱动真实 Chrome；[api.test.js](../test/api.test.js)、[stage03-exec.test.js](../test/stage03-exec.test.js) 同步既有接口/旧夹具回归；未改原始需求目录。

## 回归与证据强度

- `npm run build:client` 成功；`npm run check` 通过（含新增源码、验收脚本及构建产物语法检查）。
- `npm test`：**199 项通过，0 失败，0 跳过**（约 98.6 秒）；其中 FILE-01 路径/控制器/注册表/API 专项 7 项通过，原有连接、终端、监控、存储等回归保持。
- 隔离真实 Chrome 专项：**44 项检查通过，退出码 0**（`BROWSER_STAGE04_FILE_BROWSER_OK checks=44`），有页面错误记录则失败；验收临时 store/端口/浏览器自动清理。
- 本批未做、因此不宣称：真实公网主机、真实用户配置/主库迁移、最终 DSH Desktop 人工验收、整套历史 Chrome 套件重跑、04.2 及以后能力。

## 下一批

按 [Stage 04 计划](stage04-plan.md) 在 **04.2** 交付 FILE-02 的原始 3 条 AC（逐列升降序、目录优先与稳定次序、当前目录筛选，以及隐藏选择/刷新后的状态收口）；本批为它提供已验收的文件浏览、路径和会话隔离基础。04.0 探针仍是 04.7 的前置，不阻塞 04.2，但尚未执行。
