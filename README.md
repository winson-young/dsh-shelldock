# ShellDock · 远港

为 DeepSeek Harness（DSH）打造的 SSH 工作台插件。

 > **当前状态（2026-12-25，第九轮 Tideglass 视觉与恢复验证；用户确认的范围仍是只维护与验收 Stage 01/02 原 AC）：Stage 02 原 13 项 / 39 条 AC 自动化/隔离通过；Stage 01 为 23 / 25 条自动化/隔离通过、1 条部分、1 条范围外不交付。** 本轮没有用新界面替代功能或放宽原验收：`npm run check`、`npm test` **171 / 171**，真实 Chrome + 生产 API/services + 回环 ssh2 全量回归 **254 PASS / 4 SKIP（exit 0）**；独立 Tideglass 视觉/无障碍套件 **63 断言通过**。
 >
 > **Tideglass 界面整改。** [polish.css](src/client/polish.css) 通过 [ext.js](src/client/ext.js) 接入构建，保留原控件、键盘、焦点、拖拽与业务行为：墨海/薄荷/琥珀的统一视觉、玻璃内高光、三色监控、两行主机卡、有层次的终端与工具页、克制的入场/状态动效及减少动效旁路。修复两处真实布局错误：设置弹窗的 `nav`/`main`/`footer` 错误嵌套导致内容列被压窄；连接管理器的文件夹行错误拼接了渲染对象，显示 `[object Object]生产环境`，同时把名称也设为 `aria-hidden`。现显示「▸ 生产环境」，只有折叠符号隐藏于辅助技术，并已加入真实 Chrome 回归。最终截图均为隔离数据演示，不是用户真实桌面截屏。
 >
 > **恢复演练与边界。** 本轮用生产 SQLite 存储/API 代码在隔离副本上实际执行 **8 组恢复演练、68/68 断言通过**；真实数据库/WAL/SHM 与两份既有备份的 SHA/大小/mtime 前后未变，未在用户数据上执行恢复、未触碰其真实凭据或登录真实 SSH。演练证明正常恢复与错误拒绝，也暴露了重要风险：latest 损坏时可能静默回退旧备份且 `warnings: []`；旧恢复后若先创建新备份会遮蔽原最新备份；重复备份及未登记孤儿不纳入整体校验。详见[验收记录第九轮](docs/product-acceptance-2026-12-24.md#第九轮--tideglass-视觉恢复演练与风险边界2026-12-25)和 [恢复原报告](docs/evidence/restore-drill/report.md)（后者为本地临时证据；关键结论已记入验收记录）。**未修复这些恢复策略风险、未在真实 UI 点击恢复、未做真实物理断电/满盘，不能宣称恢复功能全签收。**
 >
 > **唯一部分项 SET-05/1** 的宿主原生主窗/菜单退出矩阵不在插件可控范围；**SET-05/3** 按用户约定范围外不交付。真实 desktop 最后的人工复验仍是第四轮核心构建；第五至九轮是此后写入的真实 Chrome 自动化增量，最终构建已核对桌面 profile 的安装链接与共享文件 SHA，并在原 GUI 发出后台重载，但未声称已通过人工视觉复验最终桌面。**421 条 AC 全量成品签收仍为 0 / 421。** 证据见 [Tideglass 截图目录](docs/evidence/tideglass/after-02-workbench.png)、[验收记录](docs/product-acceptance-2026-12-24.md)、[Stage 01 状态](docs/stage01-status.md)、[Stage 02 状态](docs/stage02-status.md)及[开发旅程](docs/shelldock-journey.html)。

## 已实现并验证的能力

| 范围 | 仓库实现与证据 |
| --- | --- |
| 目录与凭据 | [connections.js](src/host/connections.js)、[credentials.js](src/host/credentials.js)：主机/文件夹 CRUD、最近记录、搜索、跳板引用、CSV/TSV/TXT/JSON 导入；凭据经 DSH 凭据服务，不降级写明文；并发由 SQLite 租约与修订号保护。 |
| SSH 与代理 | ssh2 真实握手，密码/私钥、TOFU 首次确认与变化拒绝、逐跳跳板；独立免认证 HTTP CONNECT / SOCKS5 代理。 |
 | 工作台与设置 | [client.js](client.js)（由 [ext.js](src/client/ext.js) 与 [app.js](src/client/app.js) 构建）：DSH 侧栏与独立主区、四区六页、可拖/可键盘调节的三分隔条、**13 项 / 5 组设置**分组保存（每项都有消费方与即时或下一连接/终端的生效时点）、布局/偏好 SQLite 恢复、保存失败保留草稿与旧值、冷启动坏值逐键回退并显示全部恢复警告、后台新标签与关闭确认。每窗口标签/活动会话经同页重挂载保留，切回聊天不丢；跨浏览器窗口计数隔离、选中强调与焦点分离。管理器自动关闭将焦点严格归还原触发按钮。历史增强仍含双终端对比分屏与同列上下换位，不将其冒充任意跨列自由重排或完整工作台分屏。 |
| 键盘与可访问性 | 页头提供 `布局与尺寸`、`键盘帮助`、`选项中心`、`存储管理` 可聚焦入口；选项/存储管理弹窗拦截焦点、Esc 关闭并归还焦点；状态点具可访问名称；深/浅色焦点环与字段对比度在隔离 Chrome 实测达标。终端内普通 `Tab` 仍发补全给 Shell，`F6` 只离开键盘捕获并聚焦命令输入框，不发送输入。 |
| 交互终端 | [terminal.js](src/host/terminal.js)、[terminal-view.js](src/client/terminal-view.js)、[terminal-core.js](src/client/terminal-core.js)：真实 SSH PTY、输入/输出流、自适应尺寸、滚动、ANSI 颜色与控制序列、命令栏；编码与块/竖线/下划线光标形状只应用到下一个新终端，当前终端不重建；按会话保活并在连接关闭时回收。 |
| SFTP 与传输 | [transfers.js](src/host/transfers.js)、[tools.js](src/client/tools.js)：远端目录浏览、上传/下载队列、并发限制、进度、取消、失败保留与重试、保存到本机；单文件上限 32 MiB。关闭确认会统计并停止目标会话的排队/运行传输，不影响其它会话。 |
| 监控与诊断 | [monitor.js](src/host/monitor.js)、[monitor-view.js](src/client/monitor-view.js)、[api-remote.js](src/host/api-remote.js)：真实 Linux /proc 采集的 CPU、内存、网络；远端进程、连接与快捷命令；非 Linux/不可用有降级提示。 |
| 存储管理 | [storage.js](src/host/storage.js)、storage-legacy/storage-secrets/sync-crypto、[api-storage.js](src/host/api-storage.js)、[storage-view.js](src/client/storage-view.js)：SQLite WAL/FULL、版本迁移、VACUUM INTO 备份/校验/恢复、旧档导入台账与清理重试、配额查询/设置与淘汰、秘密扫描/审计导出、整体密文信封。页头「存储管理」打开独立对话框，不增加工具页；真实浏览器已验证键盘进入/退出；在重启后的真实 desktop 中由界面实际创建备份、校验所选备份且整体完整性通过（blobs 3 / backups 1）；恢复、旧档清理、真实长时间配额压力与掉电仍不宣称全签收。 |

 按用户最终确认，本轮只补齐和验收 Stage 01/02 原 AC，不为 Stage 03–15 新增承诺；保留的历史增强不扩张原 AC 口径。隧道页仍为能力占位；托管密钥库、代理认证、应用级托盘/退出编排（SET-05/3 明确不交付）、语言翻译、任意跨列自由重排/完整工作台分屏未实现或未交付。存储同步仅单次加密工具，解密应用/网络同步流程未交付。详见状态文档。

## 运行验证

```bash
npm ci
npm run check             # 最终源码、构建产物与回归脚本的语法检查通过
npm test                  # 171 项全部通过：后端/HTTP/SSE/真实 SSH/终端/SFTP/监控/存储管理与恢复故障注入
npm run test:browser      # 254 PASS / 4 SKIP（exit 0）：真实 Chrome + 生产 API/services + 回环 ssh2
```

### 第九轮 Tideglass 与恢复演练证据

- **视觉与可访问性。** [verify-tideglass-visual.mjs](test/browser/verify-tideglass-visual.mjs) 最终 **63 断言通过**：视觉 token 与动效、10 档宽度（含 390/320）、正常/产品减少动效/OS reduced-motion、设置弹窗桌面/移动语义与键盘、管理器文件夹名称与辅助技术名称。全量仍有 4 条不计通过：旧关闭套件 3 条宿主生命周期/旧夹具限制及 scope 的 1 条宿主生命周期或原生提示。
- **最终截图（隔离真实 API/SQLite + 虚构主机，非真实桌面）。** [未连接工作台](docs/evidence/tideglass/after-01-empty.png) · [工作台](docs/evidence/tideglass/after-02-workbench.png) · [存储管理](docs/evidence/tideglass/after-03-storage.png) · [设置](docs/evidence/tideglass/after-04-settings.png) · [连接管理器](docs/evidence/tideglass/after-05-manager.png) · [紧凑窗口](docs/evidence/tideglass/after-06-compact.png) · [宿主侧栏挤压示例](docs/evidence/tideglass/after-07-mobile.png)。最后一张仅记录受限宽度；响应式结论以隐藏模拟侧栏的 solo 390/480 测试为准。全部为真实系统 Chrome 渲染，不是概念预演。
- **恢复演练证据。** [独立恢复报告](docs/evidence/restore-drill/report.md)、[演练摘要](docs/evidence/restore-drill/drill-summary.json)、[68 条断言原始结果](docs/evidence/restore-drill/assertions.json)。真实 SQLite/WAL/SHM 与备份只读复制，生产存储/API 在隔离目录和临时端口执行；报告包含正常按新/旧 ID 恢复语义、七种非法请求拒绝、损坏候选/锁/after-swap 回滚，以及三项重要风险。此证据不是对真实用户的数据库做恢复，也不是恢复功能全签收。
- **历史真实宿主证据保留。** 安装版 DSH 0.3.0-rc.5 二进制 + 隔离 profile 的真实上传/下载等实测见[连接后截图](docs/evidence/real-dsh-connected.png)、[终端](docs/evidence/real-dsh-terminal-input.png)、[进程](docs/evidence/real-dsh-processes.png)；用户保存并重启后真实 desktop 当时加载的第四轮核心见 [desktop 验收记录](docs/product-acceptance-2026-12-24.md)。第五至九轮写于该次重启之后，只有真实 Chrome 自动化；最终构建文件已链接到 desktop profile，但未宣称在真实窗口人工复验。
- **既有 Stage 01/02 回归继续保留。** 第八轮设置套件 21 PASS、关闭/取消/自动选中/焦点套件 16 PASS / 1 SKIP、可访问性 9/9 组及多窗口/关闭/扩展等均在全量回归中；[全量设计说明、逐条 AC 与历史边界](docs/product-acceptance-2026-12-24.md)未用视觉改版替换或放宽。
## 需求基线

[需求说明与范围](docs/requirements/README.md) · [功能清单](docs/requirements/feature-inventory.md) · [交互规范](docs/requirements/interactions.md) · [验收标准](docs/requirements/acceptance.md) · [结构化需求目录](docs/requirements/catalog.json)（v0.2，139 项 / 421 条 AC）· [开发旅程与交付状态](docs/shelldock-journey.html)（离线单文件；动效区为概念预演，状态徽标来自静态交付快照）。

长驻边界：原始凭据留在 DSH 凭据服务；ShellDock 自有结构化数据进私有 SQLite。工作副本、远端文件、导入源等普通文件与同步密文信封属于存储边界；TOFU 当前存于 ShellDock SQLite，不是 OpenSSH 文件接入。
