# Stage 02 · 点亮主机：实现与验收状态

> **快照：2026-12-25（第九轮 Tideglass 视觉/无障碍整改与恢复演练；按用户确认只维护 Stage 01/02 原 AC）。** 本阶段需求清单共 **13 项 / 39 条 AC**（每项 3 条；早期“40”是计数误差）。原基线和集成轮能力保持 **自动化/隔离通过**；第九轮为设计/可访问性修复和隔离恢复验证，没有新增 Stage 03+ 功能。自动化/隔离或真实 desktop 核心实测都不等于 421 条 AC 全量成品签收。

## 当前验证结果

- **最终 `npm run check`：exit 0。** 包含所有回归脚本的最终语法/构建检查，日志 `.tmp-tools/r17-check.log`。
- **最终 `npm test`：171 / 171 通过，0 fail/skip，exit 0。** 较 Stage 02 原始 62 项，历史集成轮已增加终端数据流/编码、VT 模拟器、SFTP 队列、真实 ssh2 监控、存储备份/安全/配额/导入/管理 API；此后主要是 Stage 01 设置/焦点/关闭和存储边界故障注入，不改变 Stage 02 需求映射。日志 `.tmp-tools/r15-unit-final.log`。
- **最终 `npm run test:browser`：254 PASS / 4 SKIP（exit 0）。** 真实系统 Chrome + 临时 SQLite/生产 API/services + 回环真实 ssh2；入口已登记 `verify-stage01-scope.mjs`、`verify-stage01-settings.mjs`、[verify-tideglass-visual.mjs](../test/browser/verify-tideglass-visual.mjs)。最终构建跑全量，旧 Stage 02 回归未放宽，详见 [Stage 01 最终回归](stage01-status.md#最终回归)；日志 `.tmp-tools/r17-browser-final.log`。
- **视觉/无障碍专项：63 断言 exit 0。** 第九轮保持 Stage 02 入口/行为，新增 Tideglass 视觉 token、正常/减少动效、显示器宽度档与设置/管理器语义检查；[最终工作台截图](evidence/tideglass/after-02-workbench.png)为隔离真实 API/SQLite、虚构主机，不是用户真实桌面。审计表明旧设置窗口的导航/正文/footer 结构错位，已修为真实桌面/390 宽正确布局；管理器名称与按钮可访问名均实过。其他既有小字密度、Manager 窄表/Storage 大量按钮仍属后续经验，不称视觉全面完工或所有原 AC 已重签。
- **真实 DSH 隔离成品：安装版 0.3.0-rc.5 二进制 + 隔离 DSH_HOME/profile。** 真实 Chrome 经侧栏打开，密码连接回环 ssh2/TOFU、whoami/pwd、监控、SFTP 上传下载 cmp、进程/网络/快捷命令。截图 [连接后工作台](evidence/real-dsh-connected.png)、[终端输入](evidence/real-dsh-terminal-input.png)、[进程](evidence/real-dsh-processes.png)。
- **真实 desktop：用户保存并完全重启后，当时加载的第四轮核心构建在真实窗口通过。** 侧栏/新建主机/DSH凭据/TOFU/连接/监控/终端键盘/F6 命令栏/进程网络/快捷命令与存储备份双校验，截图 [终端](evidence/desktop-acceptance-02-terminal.webp)、[命令](evidence/desktop-acceptance-03-command.webp)、[校验](evidence/desktop-acceptance-09-verified.webp)。第五至九轮写在此后，只有自动化回归证据；最终构建已核对 profile 安装链接与 SHA，本轮未重启或人工复验最终 desktop 窗口。
- **恢复验证边界。** 第九轮独立隔离演练 68/68 断言见[持久报告](evidence/restore-drill/report.md)；确认快照新 ID/旧 ID 的整库语义与失败拒绝/回滚，也暴露静默降级旧档、旧恢复后备份改 latest、孤儿未整体校验风险。无真实用户库恢复、无满盘/物理掉电；未将风险隐瞒为“恢复全完成”，也未改变 Stage 02 的 39 AC 映射。
## 原需求逐项映射

| 项目 | 已验证范围 |
| --- | --- |
| CON-01 双入口同源 | 快速连接/管理器共用 SQLite；SSE/Broadcast 到达脏草稿；导入取消零写入。 |
| CON-03 最近记录 | 仅成功握手写入、上限30、时间单调、清空只清最近不删主机或凭据。 |
| CON-04 搜索与空态 | 多词跨字段、路径提示、方向键/Enter/Esc、空资源/清空最近后新建草稿。 |
| CON-05 标签复用 | 活动空白复用；重复点击/Enter 合并一次握手/一个标签；取消无幽灵标签。 |
| CON-06 管理器表格 | 五列/排序/拖列宽/目录树/工具栏/长字段与窄屏/Esc；识读名与焦点归还由回归覆盖（第八轮加强自动关闭回原触发控件；第九轮修复文件夹名称与虚拟节点相加、名称被整段隐藏的缺陷，显示名称正常且角色按钮的准确名称已实过）。 |
| CON-07 搜索折叠过滤 | 清空恢复树、折叠隐藏后代、过滤态改名删除只改目标修订、旧关键词不命中。 |
| CON-09 菜单与键盘 CRUD | 创建重名拒绝、F2/右键/Shift+F10/方向键/Enter/Esc、复制独立、菜单夹紧。 |
| CON-11 删除提升 | 取消零变更；软删父目录按序提升子项；重名整体拒绝。 |
| AUTH-01 编辑器与校验 | 六区入口、校验、Enter/Esc/IME/脏退出、单实例焦点归还；实际终端/快捷命令消费选项；隧道占位。 |
| AUTH-02 密码凭据 | 记住/不记住/替换/清除/坏值不降级、失败补偿、重载登录；真实 DSH 凭据服务隔离真机连接。 |
| AUTH-03 私钥认证 | 无口令/加密 ed25519、错口令重试、未授权替换拒绝、恢复可连；真实 ssh2。 |
| AUTH-11 编辑范围与并发 | 外部更新冲突保留草稿、删除不复活、另存、冻结选项快照；新会话取新值，旧凭据不覆盖新值。 |
| SES-07 首次指纹与拒绝 | 未知密钥认证前显示 SHA-256 TOFU、变化拒绝不发凭据、重连不重复；每跳独立；暂存 SQLite。 |

## 集成能力与边界（非新增 Stage 03+ 承诺）

- **交互终端。** 真实 SSH PTY、编码/流/环形缓冲/SSE，VT 模拟器和 ANSI 渲染，自适应尺寸、键盘/粘贴/IME、命令栏；普通 Tab 发远端、F6 只转移本地焦点。设置的光标/编码/保活按原 AC 边界生效，旧终端 ID/buffer/历史保持；不宣称完整 xterm.js。
- **SFTP 与诊断。** 队列 1–4 并发、进度/取消/重试/保存；真实字节一致；Linux `/proc` 监控降级明确、exec 限时/限额。混合队列取消/确认只影响目标会话由第八轮更强回归验证。
- **存储。** 管理对话框是独立页面入口而非第七工具页；真实 SQLite WAL/FULL、migration/legacy、备份恢复、配额、秘密扫描、审计、整体密文信封。SET-10 的故障注入与修复边界逐条见 [Stage 01 状态](stage01-status.md)，不把同进程 helper 的通过夸成真实长期/公网验收；第九轮 68 条隔离恢复断言与三项未修风险见[持久报告](evidence/restore-drill/report.md)。
- **仍然只是占位或按用户收窄不做。** 隧道页、托管密钥库、代理认证、任意跨列自由重排/完整工作台分屏、语言翻译、应用级托盘/退出编排不交付；远端同步只做到整体密文信封，不宣称远端同步网络/冲突合并/自动应用。SET-05/3 明确不交付，实际原生主窗/菜单退出矩阵仍留给 DSH 宿主；不再作为阻塞项。
- **测试环境。** Chrome 为真实系统浏览器；SQLite/生产 API/services 为临时测试装配；SSH/SFTP/PTY 对端为回环真实 ssh2 协议夹具而非公网/物理 Linux；个别系统权限/多显示器/真实读屏器/硬断电不在自动化证明范围。完整边界见持续更新的[验收记录](product-acceptance-2026-12-24.md)及[第九轮恢复报告](evidence/restore-drill/report.md)。
