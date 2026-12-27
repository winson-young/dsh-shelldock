# Stage 05 · 保存即回传与链接级同步 — 分批计划

**计划与范围修订：2026-12-27；LINK-02 交付记录更新：2026-12-28。** 范围依据[开发旅程](shelldock-journey.html)第五站与[原始需求目录](requirements/catalog.json)。LINK-01 按用户修订口径交付；LINK-02 已按原始三条 AC 交付源码与自动化证据；LINK-03–07 尚未实现。需求目录原文不改。

## 范围基线

旅程第五站列 LINK-01–07，每项 3 条原始 AC，共 7 项 / 21 条。LINK-08（二进制、大文件与编码换行）仍归后续 Stage 07，不在本阶段。

| 批次 | 原始范围 | 当前状态 |
| --- | --- | --- |
| LINK-01（修订） | 宿主电脑交付副本给本地编辑器，明示本地作用域、监看语义与失败恢复 | 已交付源码、自动化与隔离 Chrome 验证；按 LINK-01R 6/6 独立计数，见[状态](stage05-status.md) |
| LINK-02 | 私有受管工作副本、稳定映射持久化、身份隔离与安全命名 | **已交付**原始 3/3 的自动化证据，见[验收记录](stage05-link02-acceptance.md)；不回填 LINK-01，不覆盖 LINK-03–07 |
| LINK-03 | 仅监看已交接映射、原子保存兼容、防抖/代次排队、自写事件抑制 | planned，未实现 |
| LINK-04 | 远端 SHA-256 基线与哈希对账、冲突说明、覆盖/重载/另存三路 | planned，未实现 |
| LINK-05 | 上传状态机、离线与重连重试、确认丢失对账 | planned，未实现 |
| LINK-06 | 稳定快照、原子远端替换、属性保留、私有分块备份与降级边界 | planned，未实现 |
| LINK-07 | 状态明细、关闭后保留与重开恢复、SQLite 事务/崩溃对账、显式清除 | planned，未实现 |

## 2026-12-27 用户对 LINK-01 的范围修订

用户决定不需要编辑器预设：Windows 默认使用系统记事本；设置中可以在默认程序旁通过“浏览…”选择运行 ShellDock 的宿主电脑上的程序，并保留手工填写与恢复默认。原 LINK-01 的预设识别、真实预设 POC、自动发现与平台禁用说明不再作为本轮验收项；不把它们标成通过，也不从需求目录删改原文。

修订后的 LINK-01R 检查口径：

1. **默认与手工程序**：`editor.program` 默认为空，Windows 留空即 `notepad.exe`；仍可手工填写程序，保留 `editor.arguments` 的 `{file}` 占位与无 shell 的 argv 交付。
2. **宿主侧浏览**：设置页“浏览…”列出运行 DSH 的宿主电脑目录，不借用浏览器上传控件。程序候选在 Windows 仅列普通 `.exe` 文件（后缀大小写不敏感），目录可进入；不返回文件正文。
3. **草稿、保存与恢复**：选择或恢复默认只改设置草稿，不自动保存；恢复默认只清空程序、不清参数；点“应用并保存”后写入 SQLite，重开仍保留。
4. **可理解的失败与恢复**：找不到程序、无权限/策略阻止、不是可执行程序、启动确认超时或无法执行时，说明原因并指回浏览/恢复默认；不泄露底层错误内容。启动失败仍清理临时目录、不建立待上传/监看记录，可重新选择有效程序。
5. **作用域与同步限制可见**：设置说明、右键入口、打开成功提示及会话面板均说明程序在宿主电脑而非浏览器设备运行；启动成功仅表示已交付副本并开始监看，不保证回传；未同步副本保留。
6. **下一次打开与现有会话边界**：保存后对下一次新打开生效；已经打开的会话不被切换程序或重启，同路径重复打开仍复用现有会话。

LINK-01 实现落点：[local-files.js](../src/host/local-files.js) 的 `listLocalPrograms`/`isLocalProgram` 与 [api.js](../src/host/api.js) 的认证 `/local-programs`；[external-editor.js](../src/host/external-editor.js) 的 `externalEditorLaunchReason`；[app.js](../src/client/app.js) 与 [polish.css](../src/client/polish.css) 的选择器、草稿与恢复；[file-browser.js](../src/client/file-browser.js) 与 [file-browser.css](../src/client/file-browser.css) 的作用域提示。详见 [LINK-01 状态证据](stage05-status.md)。

## LINK-02 · 私有受管副本与持久映射（2026-12-28 交付）

本批交付的是同步链路的隔离数据底座，不新增界面，也不把既有普通自动监看当成后续完整同步状态机。

- **根与所有权**：[managed-workspace.js](../src/host/managed-workspace.js) 默认在应用数据 `store.dir/workspaces` 建私有根，可用 `root`/`workspaceRoot` 指定；所有权标记含格式、版本与当前存档 token。根必须私有、不跟随预置链接/联接点；外来根、损坏/错误所有权标记、外来文件均拒绝，不覆盖。
- **稳定映射与元数据**：[storage.js](../src/host/storage.js) 新增 `workspace_mappings`。已保存连接 UUID 来自 [connections.js](../src/host/connections.js) 的会话归属，不用展示名/地址/临时标签。id 为 `SHA-256(connectionId + NUL + canonicalPath)`，槽位按连接 UUID 与 id 分区，保存原路径、规范路径、类型、符号链接目标及解析结果、本地相对路径、基线和副本呈现状态；不存正文和密钥。
- **安全命名**：只接受 POSIX 绝对远端路径，拒绝 `..`、盘符/UNC 注入、NUL、非法文件形态及超长远端路径；本地不可表示/超长基名用确定性哈希名称，保留原始元数据。
- **副本与默认接入**：[external-editor.js](../src/host/external-editor.js) 打开默认通过 `prepareCopy` 独占/校验/复用副本，[api.js](../src/host/api.js) 默认注入该受管工作区。验证上传/重新载入后持久化基线；明确结束并成功清副本只释放副本状态，保留映射。启动失败不删除已有脏副本，复用脏候选不自动上传，远端变化而本地不同明确拒写并保留双方。

逐条验收、测试证据、最终计数与本批边界见 [LINK-02 验收](stage05-link02-acceptance.md)。

## 后续批次约束

LINK-03–07 各自仍需原始验收：只监看已交接映射、原子保存兼容、防抖与代次/自写抑制；哈希基线与冲突三路；离线与重连/确认丢失状态机；稳定快照、原子远端替换、属性保留与分块备份；完整状态明细、关闭保留、崩溃对账与显式清除。它们不能因临时副本、已有普通自动回传或受管工作区底座已存在而推定完成。每批分别补源码、自动化、实测边界并更新状态；最终 DSH Desktop 成品签收仍不计。
