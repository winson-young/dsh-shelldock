# ShellDock 产品路线 · Stage 07–15

**2026-12-29 规划基线 · 2026-12-30 更新至 10.6。** ShellDock 是 DSH 内的 SSH 工作台。先让用户能在正确的服务器上找到问题、修改文件、验证结果，再让用户自主选择把哪些上下文交给 AI。

[开发旅程](shelldock-journey.html) · [当前交付状态](implementation.md) · [Stage 07 分批计划](stage07-plan.md) · [Stage 08 交付对照](stage08-status.md) · [Stage 09 分批计划](#stage09-plan) · [Stage 10 分批计划](#stage10-plan) · [发布门槛](release-gates.md) · [原始验收清单](requirements/acceptance.md)

## 主线决策：文件只有「查看」和「编辑」两条路径

**不做内置编辑器。** 查看不会因为打开了文件、切换了工具或本机副本被修改就开始回传。需要修改时，必须明确选择「编辑」，由运行 DSH 的电脑上的外部编辑器接手。

| | 查看 | 编辑 |
| --- | --- | --- |
| 适用场景 | 看日志、核对配置、预览图片或比较差异 | 修改服务器文件 |
| 打开方式 | 只读预览；必要时交给本机查看程序打开隔离的只读副本 | 复用[外部编辑](../README.md#外部编辑)的受管工作副本，调用宿主电脑已配置的程序 |
| 能做什么 | 搜索、复制、有限读取；不提供修改或保存入口 | 在外部程序保存；工作台显示待回传、已同步、冲突或失败 |
| 对远端的影响 | 不建立保存监听、不加入回传队列、不写远端。即使外部程序另存或改变本地副本，也不得上传 | 保存落盘后才检查文件资格、连接与远端版本；冲突先暂停，用户可比较、另存、重载或确认覆盖 |
| 改变意图 | 从「查看」转「编辑」重新核对远端并打开受管副本，不沿用预览快照作写入基线 | 编辑器启动不代表上传成功。外部程序不可用时说明原因，仍可查看，不回退到内置编辑 |

这是新交互约定。现有自动回传仍限 **≤2 MiB、合法 UTF-8、无 NUL** 的文本；不因原目录提出更大的文件上限而放宽。不能安全判定的文件只提供适当的查看、属性或明确下载入口。既有[第四站外置编辑验收](stage04.7-acceptance.md)与[第五站回传验收](stage05-status.md)独立保留。

## 版本与追溯规则

| 目标版本 | 优先级 | 先解决的问题 | 原始条目 / AC |
| --- | --- | --- | ---: |
| V1.0 · 专业 SSH 工作台 | P0 · 07–10 | 在已有 01–06 基础上，完成终端、连接、文件与排障的日常流程 | 58 / 176 |
| V1.5 · 智能 SSH 工作台 | P1 · 11–13 | 经用户授权传递上下文，完善高级连接与项目工作空间 | 11 / 33 |
| V2.0 · 跨设备与个性化 | P2 · 14–15 | 可验证地迁移数据，按需求扩展外观与宿主集成 | 13 / 40 |

版本是发布目标，并非发布日期或当前包版本；Quiet Harbor 2.0 是界面设计版本。**先处理备份恢复、终端稳定性和多会话目标问题**，不等到第 14 站。版本是否可发布看[质量门槛](release-gates.md)，不能仅按编号完成率判断。

- [原始目录](requirements/catalog.json)仍为 139 项 / 421 条 AC（验收标准）。01–06 保留原归属；以下把原 07–15 的 **82 项 / 249 条 AC** 各归入一站，点击编号可回查原条款。这里的条数包含已调整、暂缓和退出主线的条款，不是承诺量或通过数。
- 表中「完善 / 复核」指复用现有能力补差；「调整」以新决策为准，不能直接勾选旧 AC；「暂缓」不排入当前版本；「不做」仅保留追溯。新增工作按场景单独验收，不抵扣原 AC。
- 07.1 已实现终端查找和应用全屏还原；桌面全屏待验。07.2 已实现命令草稿与历史，07.3 已实现排版、独立缩放与主题预览。07.4 已实现命令栏补全、鼠标与光标、编码和快捷键。其后插入的 [07.4.1–07.4.5 SFTP 性能专项](implementation.md#sftp-performance)已完成隔离验证，覆盖并行传输、目录缓存与预取、分批显示、虚拟滚动及限速，不改变原始需求归组。[07.5 终端质量回放](implementation.md#terminal-quality)修复输入法失焦误提交并固化可重复检查；隔离回放 19/19，真实桌面、系统输入法、8 小时长稳仍待验。AI 可提前验证宿主能力，不应阻塞 V1.0；不恢复旧版五落位或四套预设。

## Stage 07 · 终端体验与操作效率

[V1.0 · P0 · 原始 10 项 / 30 条 AC](shelldock-journey.html#stage-07)。找到长日志里的错误，切换分屏也不丢搜索状态。按[分批计划](stage07-plan.md)推进。

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [TERM-02](requirements/acceptance.md#term-02)、[TERM-03](requirements/acceptance.md#term-03) | 07.1 · 查找已实现，桌面全屏待验 | 屏幕与回滚统一查找，分屏独立计数与循环定位；复核 Esc、系统全屏及双窗口还原。 |
| [TERM-04](requirements/acceptance.md#term-04)、[TERM-06](requirements/acceptance.md#term-06) | 07.2 · 按修订范围实现 | 分屏草稿、目标复核、多行预览；历史按主机隔离，只填入不执行，可关闭记录或跳过本次。远端历史默认关闭。 |
| [TERM-07](requirements/acceptance.md#term-07)、[TERM-08](requirements/acceptance.md#term-08) | 阅读体验已实现 | 字体、行高、分屏缩放、六套主题与本机自定义配色；回环切换不重建 Shell，真实桌面待验。 |
| [TERM-05](requirements/acceptance.md#term-05)、[TERM-10](requirements/acceptance.md#term-10)、[TERM-11](requirements/acceptance.md#term-11)、[TERM-12](requirements/acceptance.md#term-12) | 补全提前，完善输入兼容 | 补全只作用于命令框，不抢 Shell 的 Tab；复核编码、输入法、光标、鼠标与快捷键冲突。 |

**验收场景**：暂停跟随新输出后能读旧日志并看到新增行提示；两屏搜索不同词互不影响。关闭查找还焦终端，多行粘贴先预览，不直接执行。

## Stage 08 · 服务器与连接管理

[V1.0 · P0 · 原始 12 项 / 37 条 AC](shelldock-journey.html#stage-08)。让用户迅速连上目标主机，并始终分清生产与测试环境。

**08.1–08.6 已分批实现，非 37/37 签收。** [逐批证据与待验项](stage08-status.md)区分第八站原始需求、新增临时直连和第十四站提前提供的手动导入。

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [CON-02](requirements/acceptance.md#con-02)、[CON-08](requirements/acceptance.md#con-08)、[CON-10](requirements/acceptance.md#con-10)、[CON-12](requirements/acceptance.md#con-12) | 完善目录 | 复用命令面板搜索；增强收藏、标签、批量连接与移动、回收站和恢复。 |
| [CON-13](requirements/acceptance.md#con-13)、[CON-14](requirements/acceptance.md#con-14) | 调整复制策略 | 检查跳板依赖；默认只复制配置，不自动复制密码及其他敏感凭据。 |
| [AUTH-06](requirements/acceptance.md#auth-06)、[AUTH-07](requirements/acceptance.md#auth-07)、[AUTH-08](requirements/acceptance.md#auth-08) | Agent 认证提前 | 优先复用本机 SSH Agent；主机登录命令默认关闭，明确主机终端设置覆盖范围。 |
| [IMP-01](requirements/acceptance.md#imp-01)、[IMP-06](requirements/acceptance.md#imp-06)、[IMP-07](requirements/acceptance.md#imp-07) | 完善导入 | OpenSSH、文本表格、JSON 与去重报告，另提前提供 Xshell 和 FinalShell 手动导入。XLSX 暂缓。 |

**[08.1 · 快速连接](implementation.md#quick-connect)** 已实现并通过隔离回环验证：命令面板输入 `user@host[:port]` 或 `user@[IPv6][:port]`，选择临时密码直连，无需保存主机。已有会话和已存主机仍优先显示。

**[08.2 · 服务器目录](implementation.md#host-directory)** 已实现收藏、标签、环境与多词组合筛选。生产会话显示文字标识，远端删除、冲突覆盖和非原子回传需额外核对目标。标记仅存于本机浏览器，不同步。

**[08.3 · 批量管理](implementation.md#catalog-batch)** 已实现跨筛选多选、限并发连接与逐台认证、事务式移动、拖放调序及非敏感标记预览。涉及生产主机时额外核对。

**[08.4 · 复制与回收站](implementation.md#host-lifecycle)** 已实现独立复制跳板链、可选凭据复制、删除依赖预览、恢复改名和逐项彻底删除。默认仅复制配置。

**[08.5 · 认证与主机级设置](implementation.md#host-access)** 已实现本机 SSH Agent、可选的单次登录命令、终端有效值与一键恢复全局。已连接会话保持参数，重连后应用新值。

**[08.6 · 连接配置导入](implementation.md#connection-import)** 已实现 Xshell、FinalShell、OpenSSH 和 CSV / TSV / TXT 多文件预览、身份去重、选择性导入与来源报告。保留连接清单 JSON；第三方密码与私钥不迁移，表格密码默认丢弃。

**验收场景**：临时连接不强迫保存。生产目标在标签、标题和批量预览里均有文字标识，不能只靠颜色；高风险文件操作额外确认。

<a id="stage09-plan"></a>

## Stage 09 · 文件与命令生产力

[V1.0 · P0 · 原始 22 项 / 67 条 AC](shelldock-journey.html#stage-09)。先分清查看与编辑，再把终端、文件和常用命令连起来。

**分批计划**：09.1 是新增查看体验，不抵扣原始 AC。其余批次按下表推进；原始编号和取舍见后表。

| 批次 | 范围 | 进度 |
| --- | --- | --- |
| [09.1 · 文件只读查看](implementation.md#file-view) | UTF-8 文本、日志段内查找、JSON 格式化、图片和大文件按段读取 | 已实现，隔离验证 |
| [09.2 · 终端与文件双向联动](implementation.md#file-link) | 目录跟随开关、反向进入、拖入路径、选区反查、最近目录与收藏 | 已实现，隔离验证 |
| [09.3 · 文件管理增强](implementation.md#file-operations) | 名称与路径搜索、隐藏项、目录大小、批量改名、链接、权限、移动和合并 | 已实现，隔离验证 |
| [09.4 · 外部编辑安全增强](implementation.md#editor-safety) | 复核普通文件、2 MiB 上限、全文 UTF-8 与 NUL；格式改写暂停回传，冲突和格式同时提示 | 已实现，隔离验证 |
| [09.5 · 快捷命令与草稿](implementation.md#command-workspace) | 分组与排序、搜索、收藏、参数模板、共享多行草稿、整行发送与选区转存 | 已实现，隔离验证 |
| [09.6 · 多目标发送与传输实测](implementation.md#command-delivery) | 焦点终端、勾选与确认、防重发、失败停止，大小文件及受限链路实测 | 已实现，隔离验证；公网待验 |

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [FILE-03](requirements/acceptance.md#file-03)、[FILE-05](requirements/acceptance.md#file-05)、[FILE-07](requirements/acceptance.md#file-07)、[FILE-11](requirements/acceptance.md#file-11) | 完善文件操作 | 目录跟随可关闭，路径可反向填回终端；完善链接、权限、移动、合并与部分失败提示。 |
| [LINK-08](requirements/acceptance.md#link-08) | 调整外部编辑边界 | 以本页 2 MiB 和全文检查为准。BOM、换行格式或尾换行改变必须逐次确认，不提供自动接受或二进制、大文件的编辑回传。 |
| [FILE-15](requirements/acceptance.md#file-15)、[FILE-19](requirements/acceptance.md#file-19) | 09.6 按修订范围验证 | 复用流式队列和进度入口，已跑加密回环、模拟弱网、小文件和大文件对照；真实网络仍待复验，不强制目录内 64 并发或重复弹窗。 |
| [CMD-01](requirements/acceptance.md#cmd-01)、[CMD-02](requirements/acceptance.md#cmd-02)、[CMD-05](requirements/acceptance.md#cmd-05) | 09.5 按修订范围实现 | 分组、搜索、收藏、参数模板、多行命令草稿及选中转存。命令草稿不承担远端文件编辑。 |
| [CMD-03](requirements/acceptance.md#cmd-03)、[CMD-04](requirements/acceptance.md#cmd-04) | 09.6 已实现，桌面待验 | 默认当前焦点分屏；多目标预览、勾选、确认，每会话最多一份，不常驻广播，目标变化重新确认。 |
| [FILE-10](requirements/acceptance.md#file-10)、[FILE-16](requirements/acceptance.md#file-16)、[FILE-17](requirements/acceptance.md#file-17) | 暂缓 | 按实际需求再评估菜单定制、剪贴板文件缓存、打包传输。 |
| [FILE-09](requirements/acceptance.md#file-09) | 不做 | 保留普通删除确认和失败反馈，不引入快速 rm 删除。 |
| [EDIT-02](requirements/acceptance.md#edit-02)、[EDIT-03](requirements/acceptance.md#edit-03)、[EDIT-04](requirements/acceptance.md#edit-04)、[EDIT-05](requirements/acceptance.md#edit-05)、[EDIT-06](requirements/acceptance.md#edit-06)、[EDIT-08](requirements/acceptance.md#edit-08) | 不做内置编辑器 | 原第七站六项只作历史追溯；旧第四站 EDIT-01、EDIT-07 仍归第四站，不重启、不计通过。 |

**双向定位**：09.2 已支持终端目录跟随、选区反查、复制和拖入路径、最近目录与收藏。反向进入目录先生成 `cd` 草稿，不自动执行。09.3 已支持切换点文件、递归搜索名称或路径、按需统计目录大小。09.1 已支持日志与配置文本、JSON 格式化、图片和有限的大文件分段读取；Markdown 默认按文本查看。

**验收场景**：同一文件先查看再编辑：查看无监听、无回传；外部保存后如远端已改，必须先展示冲突。09.1 已覆盖日志搜索、文本与图片只读预览，09.2 已覆盖路径收藏。09.3 已覆盖批量改名预检、权限回读、目录合并与部分失败保留。

**09.4 验证**：已在隔离环境对同一文件先查看再编辑，检查格式变更、取消及非原子替换需另行确认；另用自动化覆盖远端并发修改、令牌失效及备份。未回填原始 LINK-08 的三条 AC。

**09.5 验证**：隔离回环核对模板只填不发、整行选区、末行不回车、共享草稿恢复和普通命令登录。原分屏输入框仍独立。

**09.6 验证**：卡片与草稿共用发送范围，投递到现有 SSH 终端。取消不发，成员、环境或分屏变化后须重新确认；已开始的写入逐台报告，不自动重试。传输验证含失败停止、重试、按范围清除成功记录及 [12 组加密 SFTP 回环实测](evidence/stage096-transfer.json)。小文件未证明提高并发一定更快。六批实现已交付，真实 DSH Desktop 与公网验收未签收。

<a id="stage10-plan"></a>

## Stage 10 · 服务器可观测与故障排查

[V1.0 · P0 · 原始 14 项 / 42 条 AC](shelldock-journey.html#stage-10)。底栏先给摘要，点击再看趋势、进程和连接，不另做长期监控平台。

**第十站分六批**。10.1 对应 MON-01，10.2 对应 MON-02，10.3 对应 MON-03 和 MON-04，10.4 对应 PROC-01、02、03、05 的只读范围，10.5 对应 NET-01 至 NET-03 的本机会话视图。10.6 完成排障联动与多会话短测。六批均通过隔离验证，桌面验收另计。

| 批次 | 范围 | 进度 |
| --- | --- | --- |
| [10.1 · 监控采集与可靠性增强](implementation.md#monitor-sampling) | 会话内 Linux 采集、分项降级、10 秒超时、停采与非实时快照 | 已实现，隔离验证；桌面待验 |
| [10.2 · 服务器监控仪表盘](implementation.md#monitor-dashboard) | 底栏与响应式详情、120 秒趋势、八分区显隐与本机持久化 | 已实现，隔离验证；桌面待验 |
| [10.3 · 多网卡与系统信息](implementation.md#monitor-interfaces) | 按主机记忆网卡，切换合计历史；按需读取、复制系统信息 | 已实现，隔离验证；桌面待验 |
| [10.4 · 进程管理器增强](implementation.md#process-manager) | Linux 进程筛选与排序、可见时刷新、身份跟随、按需多标签详情与权限提示 | 已实现，隔离验证；桌面待验 |
| [10.5 · 网络连接管理](implementation.md#network-connections) | Linux TCP/UDP 归属、对端筛选、多标签详情、逐连接吞吐和 `/proc` 回退 | 已实现，隔离验证；桌面待验 |
| [10.6 · 故障排查联动与性能验收](implementation.md#diagnostic-links) | 指标排行、按 PID 和启动时间互查进程和连接、手选摘要、多会话开销及资源回收 | 已实现，短时隔离验证；桌面与长稳待验 |

**10.1 验证**：真实 Linux 普通用户通过单条 SSH 连接同时使用终端和采样。12 秒阻塞触发 10 秒超时，之后恢复；6 个采样通道均已关闭。浏览器回环确认缺失数据不显示为零，断线快照不冒充实测。

**10.2 验证**：全隐藏后刷新仍保留设置，恢复网络时可查看隐藏期间的速率。键盘和右键共用同一选择区，窄窗单列。

**10.3 验证**：双卡合计立即显示历史；模拟部分缺失、全部缺失和恢复时，主机保存的选择不变。普通 Linux SSH 登录实测每次读取系统信息只用一个 exec；缺少常用工具时其余字段可用。

**10.4 验证**：同一 SSH 登录读取列表和受控进程详情，启动时间不符即拒绝。隔离工作台验证选中行跟随排序、PID 复用清选、切页停采和断开重连。

**10.5 验证**：普通用户 SSH 回环对照服务器发出 2 MiB、收到 1 MiB，方向和字节差值均吻合。无 `ss` 时仍能识别监听归属；浏览器以 5,002 条连接验证截断和分页。

**10.6 验证**：PID 复用后不误选，三类摘要均与预览一致。[十会话加速采样](evidence/stage106-monitor.json)完成 1,060 次请求，无失败或超时；含预热与取消测试的 1,112 个 SSH 通道全部回收。

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [MON-01](requirements/acceptance.md#mon-01)、[MON-02](requirements/acceptance.md#mon-02)、[MON-03](requirements/acceptance.md#mon-03)、[MON-04](requirements/acceptance.md#mon-04) | 四项已实现，桌面待验 | 隐藏分区仍采样，隐藏工作台暂停轮询。网卡选择跟随主机，历史留在会话。系统信息按需读取，不额外轮询。 |
| [PROC-01](requirements/acceptance.md#proc-01)、[PROC-02](requirements/acceptance.md#proc-02)、[PROC-03](requirements/acceptance.md#proc-03)、[PROC-05](requirements/acceptance.md#proc-05) | 只读范围已实现，桌面待验 | 环境变量限白名单；详情不轮询，重连不继承旧进程。 |
| [NET-01](requirements/acceptance.md#net-01)、[NET-02](requirements/acceptance.md#net-02)、[NET-03](requirements/acceptance.md#net-03) | 会话内只读范围已实现，桌面待验 | 监听行汇总连入，外连按进程归组；对端详情可复制。UDP 与 `/proc` 不填 TCP 吞吐。 |
| [PROC-04](requirements/acceptance.md#proc-04) | 后续增强 | 进程操作另行确认，复核身份，目标已变化则停止。 |
| [NET-04](requirements/acceptance.md#net-04)、[NET-05](requirements/acceptance.md#net-05) | 暂缓 | IP 归属地与路由追踪不进首版。 |

**按需深入**：支持多网卡和短期趋势对比；异常提示与诊断导出后续评估，不建设长期告警平台。

**验收场景**：断线或无权限时明确数据来源和最后更新时间，不能把采集失败画成零负载；可复制用户选定的诊断摘要。

## Stage 11 · AI 协作工作台

[V1.5 · P1 · 原始 1 项 / 3 条 AC](shelldock-journey.html#stage-11)。把用户选中的错误带入 DSH 对话，分析建议只回到草稿。先核实宿主接口、授权和可撤销边界。

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [SES-13](requirements/acceptance.md#ses-13) | 独立评估 | 原条款只标识外部 CLI 编程智能体，不能代表 AI 协作已交付。 |

**验收场景**：终端输出、监控摘要和差异均由用户主动选择、预览并确认；默认不发送，不附带凭据。把远端内容当作不可信数据，不据此自动执行。取消后零发送，AI 建议只填入明确目标的输入框，用户检查后执行。

## Stage 12 · SSH 高级连接与隧道

[V1.5 · P1 · 原始 8 项 / 24 条 AC](shelldock-journey.html#stage-12)。普通连接保持简单，密钥管理与转发放在高级入口。

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [AUTH-04](requirements/acceptance.md#auth-04)、[AUTH-05](requirements/acceptance.md#auth-05) | 后移 | 评估托管密钥库、指纹确认、轮换与缺失恢复。 |
| [AUTH-09](requirements/acceptance.md#auth-09)、[AUTH-10](requirements/acceptance.md#auth-10) | 增强 | 在已有代理、跳板基础上完善认证、逐跳失败说明与连接诊断。 |
| [TUN-01](requirements/acceptance.md#tun-01)、[TUN-02](requirements/acceptance.md#tun-02)、[TUN-03](requirements/acceptance.md#tun-03)、[TUN-04](requirements/acceptance.md#tun-04) | 独立规划 | 本地、远程与动态端口转发分开设置；提供安全默认值、启动与停止、状态诊断、断线和重连策略。 |

**验收场景**：单条隧道失败不打断其他通道；断开后不能显示仍可用，重连明确展示每条转发是否恢复。

## Stage 13 · 工作空间与多窗口

[V1.5 · P1 · 原始 2 项 / 6 条 AC](shelldock-journey.html#stage-13)。工作空间保存项目结构，不保存正在运行的远端进程。

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [WS-09](requirements/acceptance.md#ws-09)、[WS-10](requirements/acceptance.md#ws-10) | 先验证宿主能力 | 独立面板与多窗口迁移后做；窗口管理不可用时保留单窗口工作空间。 |

**验收场景**：保存服务器引用、标签顺序、分屏结构、常用目录、工具状态和命令组。重新打开先恢复布局，由用户选择是否连接，不重放命令；迁移失败保留原窗口。

## Stage 14 · 数据迁移、备份与同步

[V2.0 · P2 · 原始 7 项 / 22 条 AC](shelldock-journey.html#stage-14)。先验证本机备份与恢复，再做可携带的迁移包，最后评估自动同步。

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [IMP-02](requirements/acceptance.md#imp-02)、[IMP-03](requirements/acceptance.md#imp-03)、[IMP-04](requirements/acceptance.md#imp-04)、[IMP-05](requirements/acceptance.md#imp-05) | 按迁移需求安排 | Xshell、FinalShell 手动导入已提前至 08.6；第三方目录自动发现、更多版本兼容性、SecureCRT 与 MobaXterm 按需求后置。 |
| [SET-06](requirements/acceptance.md#set-06)、[SET-07](requirements/acceptance.md#set-07)、[SET-08](requirements/acceptance.md#set-08) | 自动同步后置 | 服务接入、合并、冲突和删除传播单独验证；默认不带密码，不同步私钥或设备专属路径。 |

**实施顺序**：本机恢复演练 → 连接与设置导入导出（CSV、JSON）→ 跨设备迁移包 → 按需接入第三方客户端 → 评估自动同步。

**验收场景**：导入前可预览差异，损坏包不得替换可用库。模拟冲突与恢复失败，证明可回退后才考虑自动调度。现有恢复问题须在 V1.0 前复核，不留到本阶段。

## Stage 15 · 个性化与生态扩展

[V2.0 · P2 · 原始 6 项 / 18 条 AC](shelldock-journey.html#stage-15)。只扩展确有需求的外观和偏好，避免重复实现宿主职责。

| 原始编号 | 决策 | 当前范围 |
| --- | --- | --- |
| [TERM-09](requirements/acceptance.md#term-09)、[FILE-04](requirements/acceptance.md#file-04) | 可选增强 | 终端背景、文件图标主题按需提供；优先复用已有分类图标，不建设图标市场。 |
| [LOC-01](requirements/acceptance.md#loc-01)、[LOC-02](requirements/acceptance.md#loc-02)、[LOC-03](requirements/acceptance.md#loc-03) | 暂缓 | 先验证能否复用宿主本地终端；无法隔离身份、文件能力与批量目标时不开放。 |
| [SET-09](requirements/acceptance.md#set-09) | 明确宿主边界 | 更新、托盘与应用生命周期归宿主；插件不另做独立更新器或托盘。 |

**验收场景**：可导入导出快捷键方案、分享命令模板；导入时提示冲突，不执行模板。外观资源失效时可恢复默认，不影响终端可读性。
