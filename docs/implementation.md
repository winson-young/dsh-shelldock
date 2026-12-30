# ShellDock · 实现细节与验证记录

[返回首页](../README.md) · [第八站交付对照](stage08-status.md) · [功能与实现](#已实现并验证的能力) · [外置编辑的覆盖边界](#外置编辑的覆盖边界) · [运行验证](#运行验证)

以下按交付批次保留原有开发记录。各批的测试数量对应当时的版本，不等于当前版本的桌面验收结果。

<a id="connection-import"></a>

## 2026-12-30 · Stage 08.6 · 连接配置导入与去重

本批在 IMP-01、IMP-06 与 IMP-07 文本部分之外，提前实现 Xshell 和 FinalShell 的手动导入。只处理 SSH 连接配置，不提供外部客户端密码或密钥库迁移。不会后台查找、改写第三方数据目录，也不会试连。

### 可用来源与边界

- [客户端会话](../src/host/import-clients.js)：Xshell 按 INI 段和键白名单提取连接、会话与认证字段，缺协议按 SSH、缺端口按 22，公钥转待选私钥。支持 UTF-8、UTF-16 与 GBK。[XTS](../src/host/import-xts.js) 在内存读取标准 ZIP 中储存或 Deflate 的 `.xsh` 条目，检查路径、大小、CRC 与中央目录，不解包到磁盘；展开总量上限 32 MiB。加密、损坏、无会话或非标准容器请改选原始 Sessions。
- FinalShell 选 `conn` 或 `*_connect_config.json`，结合 `folder.json` 的文件夹名、ID 与父 ID 还原目录。映射损坏时保留上传目录并提示。识别 `type:100` / SSH、`user_name`、`authentication_type:1/2`（密码/私钥）以及 `enable_monitor` 等监控开关，显式关闭时禁用 exec。非 SSH 或未知协议跳过；未识别的认证不猜测。未迁移源时间、代理、转发、命令或外观偏好。
- [OpenSSH](../src/host/import-openssh.js)：每个具体别名一行，通配与否定匹配、首值优先、令牌展开、首个 IdentityFile 和末跳 ProxyJump。Include 仅匹配上传集合（相对目录、glob、最多 16 层、256 次读取、展开后 10000 行）；点默认配置只读宿主 `~/.ssh/config`，需要 Include 时请手选文件夹。不会执行 Match、ProxyCommand、转发或命令。只关联唯一候选，取消勾选、歧义、循环或不支持的跳板在预览中提示不设置。
- [表格](../src/host/import-table.js)：前十行匹配中英文主机列，支持 `sep=`、引号、跨行、分号、Tab、逗号、`user@host`、`[IPv6]:port` 及双向斜杠分层。空名称回退地址；没有用户名时可在读文件前填写默认值。双语 CSV 模板可回读。XLSX、XLS、ODS 尚不支持。旧连接数组 / `{hosts:[...]}` JSON 每文件保留 2 MiB、2000 条限制，不导入秘密列。

### 预览、确认与敏感数据

- [导入弹窗](../src/client/import-dialog.js) 记忆本次运行最后手选的来源。多选同一格式；文件夹模式仅发送匹配的配置文件，最多 10000 个、合计 10 MiB。文件按字节传给宿主，**Base64 并非加密**。只向可信宿主发送配置，尤其是包含表格明码密码的文件。导入不等于加密备份。
- [导入计划](../src/host/import-plan.js) 按规范地址、端口、区分大小写的用户名跨目录去重，并保留同级同名保护。新接口的预览令牌绑定请求与解析结果；确认时重新校验，按来源顺序只建勾选行及需要的祖先，目录写入同一 SQLite 事务。来源、行号、说明、未选/已存在/重复/跳过/失败按页展示；成功后在管理器定位首条。旧 `{filename,text}` 接口仍按原元数据契约工作。
- 外部客户端仅映射允许字段，不解密认证信息。新接口的私钥路径只作预览提示，私钥行存空字符串而非 Agent 使用的 NULL；选定本机私钥前拒绝 SSH 和保存口令。表格密码默认丢弃，仅用户显式选择后将选中密码认证行的原值写入 DSH 凭据服务。密码通过请求内 WeakMap 关联，不进入预览、报告或 SQLite。新凭据回读核对，异步操作后在事务里重验目录；出错时逆序补偿，清除失败明确报告。此补偿不承诺跨进程崩溃的分布式事务。

### 验证

- `node --test test/imports.test.js test/stage086-*.test.js`：68 项全部通过。解析、编码、XTS、目录、身份、跳板、预览绑定、撤选、私钥状态、模板回读、模拟凭据写入及 SQL 中途失败、目录并发变化，含原导入回归。
- `npm run build:client` 两次产物 SHA-256 一致（`6e4e2313…`）；`node test/browser/build.mjs`、`npm run check` 通过；`npm test` 共 726 项，725 通过、0 失败，Windows 跳过 1 项 POSIX 执行位测试。
- 隔离浏览器、临时 SQLite、内存凭据：多选 Xshell SSH/Telnet，回车和空格勾选、导入公钥行并定位；FinalShell 目录恢复为“研发”，端口 2201，exec 关闭；CSV 跨来源重名地址识别、掩码与默认不保存，取消后目录不变；OpenSSH 取消勾选末跳后目标无跳板引用。仅用合成样本，未读取真实配置、未修改安装版或验证各客户端实际版本。

<a id="host-access"></a>

## 2026-12-30 · Stage 08.5 · SSH Agent、登录命令与终端继承

基线 `4afeade`。对应 [AUTH-06](requirements/acceptance.md#auth-06)、[AUTH-07](requirements/acceptance.md#auth-07) 和 [AUTH-08](requirements/acceptance.md#auth-08)。

- [Agent](../src/host/ssh-agent.js) / [连接服务](../src/host/connections.js)：保留 schema 4 的约束，Agent 使用公钥认证行（`privateKey`、`private_key_path IS NULL`，区别于待选私钥的空字符串、`options.agent.address`），对外 `authType: agent`。配置损坏时拒绝认证，不回退到文件或密码。`POST /hosts/agent-keys` 仅返回公钥类型、SHA-256 指纹和注释。每次认证重新获取有序身份，由本地 Agent 签名，禁用转发，跳板与目标分别处理。仅支持 OpenSSH Agent 协议，不调用 Pageant 或系统命令。
- [登录命令](../src/client/login-command.js)：在浏览器本地快捷命令库为旧项补稳定 ID。主机及会话快照只有 `loginCommandId`，不存正文。SSH 通道申请与 Shell 就绪分开；[终端服务](../src/host/terminal.js) 在绑定通道后发 `ready`，也通知迟到的 SSE 订阅者。首分屏按会话去重，写入前复查命令和目标；失效、已删除或结果不确定不重放。使用交互终端编码和原有目录跟随路径，不启用额外 exec，也不写本地输入历史。
- [编辑器](../src/client/host-access.js) / [主机选项](../src/host/host-options.js)：显示终端生效值，重置后不持久化 `inherit` 覆盖项；分屏使用会话快照。命令工具默认保留单窗执行结果；关闭末行回车时必须有就绪的交互终端，不降级到独立 exec。

**隔离回环**：临时 Windows 命名管道、测试密钥、真实 `ssh2` 服务、临时 SQLite 和内存凭据服务。浏览器切换 Agent 后探测次数为 0；主动检测显示指纹和注释，信任主机前签名为 0。使用 Agent 登录后凭据记录为 0。首分屏收到 `cd /home/tester/projects` 与 `pwd`，工作目录实际改变，第二分屏输入为空。恢复全局后原两屏保持 GBK / vt100，重连两屏使用 UTF-8 / xterm-256color；关闭回车仅末行不执行。删除命令再重连，两屏均无输入且有跳过提示。更改为不存在的测试管道后旧会话保留，重连失败可直达 SSH 认证设置。未接入用户实际 Agent 或生产主机；未在 macOS、Linux 或已安装 Desktop 插件上实测。

**回归**：`node --test test/stage085-*.test.js` 20/20 通过。`npm run build:client` 重建前后产物 SHA-256 一致；`node test/browser/build.mjs`、`npm run check` 通过。`npm test` 664 项，663 通过、0 失败，Windows 跳过 1 项 POSIX 执行位检查。

<a id="host-lifecycle"></a>

## 2026-12-30 · Stage 08.4 · 复制连接与回收站

基线 `11acde2`。对应 [CON-12](requirements/acceptance.md#con-12)、[CON-13](requirements/acceptance.md#con-13) 和 [CON-14](requirements/acceptance.md#con-14)。按[第八站修订范围](roadmap.md#stage-08--服务器与连接管理)，凭据复制改为显式选择。

- [复制服务](../src/host/clone-host.js)：`POST /hosts/clone` 只从活动记录读取配置，按主机到逐级跳板的 ID 和版本核对预览。各自原目录追加唯一名称、ID 和创建时间，重映射链路，保留代理、终端、exec 及私钥路径，不继承最近连接或命令历史。每次默认不写凭据；显式选择后分配独立凭据键，读取、写入或校验失败时撤销本次写入，整条链在一个 SQLite 事务中发布。
- [回收站](../src/host/recycle.js)：`/hosts/preview-delete` 反向遍历活动引用，删除和彻底删除均重验依赖清单，不改动引用者。软删除保留凭据，沿用历史清理触发器；`/hosts/restore` 保留 ID，原文件夹不可用时退回根目录，重名需改名。`/hosts/purge` 仅接受已删除项，须逐项确认、凭据服务可读、删除后回读为空，再移除数据库记录。失败时尝试恢复并回读原凭据；补偿失败单独报告。两个存储不具备跨服务崩溃原子性。
- [管理器](../src/client/host-actions.js)：复制或恢复后定位新行；回收站主机不能连接、批量选择或复制凭据。旧草稿仍可无原凭据另存。副本独立保留本地环境、标签及收藏；彻底删除同样不终止既有会话，生产主机仅保留本地 ID 对应的生产保护标记，防止其他窗口的在用会话丢失风险提示。

**隔离验证**：使用临时 SQLite、内存凭据服务和真实 `ssh2` 回环。在浏览器建立三层链，默认复制后凭据仍为 3 条，取消不新增记录，显式复制后为 6 条。删除预览列出直接及间接引用，重名恢复被拒后改名成功。恢复的网关和独立网关副本均不重输密码登录，得到两个 Shell。取消彻底删除保留 6 条凭据，确认后仅剩 5 条，原链再连报 `JUMP_HOST_UNAVAILABLE`。多跳转发由测试替身验证，未接入用户的主机或真实凭据服务，不作为 Desktop 整体验收。

**回归**：`npm run build:client` 两次产物 SHA-256 一致，`node test/browser/build.mjs`、`npm run check` 通过。新增专项 22/22，`npm test` 共 644 项，643 通过、0 失败、1 项因 Windows 不提供 POSIX 执行位跳过。覆盖预览过期、凭据写入和删除回读、SQL 回滚、并发删除跳板、生产标记保护。

<a id="catalog-batch"></a>

## 2026-12-30 · Stage 08.3 · 连接管理器批量操作

基线 `c7bd0a2`。对应 [CON-08 多选与批量连接](requirements/acceptance.md#con-08) 和 [CON-10 拖放](requirements/acceptance.md#con-10)。

- **选择与预览。** [批量控件](../src/client/catalog-batch.js)按类型和 ID 记录勾选，与编辑、重命名、删除所用的焦点行分离。全选与反选只影响可见有效行；筛选和折叠不丢失隐藏选择，预览中标明隐藏项。连接和标记不展开文件夹。超过 10 台有效主机、涉及生产或隐藏选择时，先展示连接预览；生产目标需额外勾选。目录、标记或可见范围变化可使预览失效。
- **认证与结果。** [连接队列](../src/client/connection-batch.js)最多并行处理 3 台主机。需要交互时，同一台主机从密码或私钥口令、指纹核对到重试独占提示窗口，已有凭据可直接使用。新输入不记住、不跨主机复用。传入主机版本号，宿主在读取凭据、建链和会话登记时核验；已变更的指纹不允许覆盖。仅成功会话生成标签，跳过单台不影响其余；停止未完成连接按尝试 ID 取消，迟到的成功会话断开。逐台显示成功、失败或跳过，成功项不因停止而断开。
- **移动。** [宿主事务](../src/host/connections.js)经 `POST /catalog/move-many` 接收带版本号的节点引用、目标和 `inside/before/after`。文件夹与主机沿用各自的顺序；按当前可见顺序移动，隐藏项随后按勾选顺序追加。只移动选中子树的最高节点，生产后代也进入核对范围。目标失效、同名、循环或写入失败则整批回滚。移入后返回默认排序并展开目标路径。
- **标记。** 仅收藏、环境和标签可以批量编辑，预览列出变更前后值，无变化项单列。标记写入沿用浏览器本地存储，校验通过后一次写入；存储失败不提交页面状态。不批量修改登录身份、认证、代理或其它连接配置。

**验证。** `node --test test/stage08-batch.test.js test/stage08-move.test.js test/stage08-queue.test.js` 覆盖选择与过期预览、各类落点、SQLite 故障回滚、握手期间版本变更、交互串行、并发上限和停止。隔离浏览器使用临时 SQLite、内存凭据服务及同一本机 ssh2 回环端点的 12 条主机记录。选中 11 台可见主机和 2 个文件夹，在预览中取消，零启动；10 台直接进入认证，跳过首台并连接第二台后停止，结果 1 成功、9 跳过。另验两台生产主机核对、逐台提示、跨筛选标记、反选与父子混选拖放；拖放后仍为 12 台，层级正确。关闭后会话和新增凭据均为 0。未安装到当前 DSH Desktop，未做公网验收。

**全量回归。** 连续两次 `npm run build:client` 的 SHA-256 一致；`node test/browser/build.mjs`、`npm run check`、`npm test` 均退出 0。622 项中 621 通过、0 失败，Windows 跳过 1 项 POSIX 执行位检查。

<a id="host-directory"></a>

## 2026-12-30 · Stage 08.2 · 服务器目录与生产环境核对

基线 `5975a78`。本批交付[第八站](roadmap.md#stage-08--服务器与连接管理)的目录与环境提示，不含批量修改、回收站、认证和导入扩展。

- **本地标记。** [标记模型](../src/client/host-marks.js)沿用站点本地存储 `shelldock.hostMarks`，按已保存主机 ID 关联，不按地址猜测，不进入 SQLite、凭据或同步存档。兼容旧收藏与环境记录，损坏条目只保留合法字段；同源窗口监听存储变化。标记仅作本机提示，换浏览器或清除站点数据后不能依赖它判断环境。
- **筛选与搜索。** [侧栏和管理器](../src/client/app.js)共用[筛选和标签控件](../src/client/host-directory.js)，各自保留视图条件。收藏、环境（含未标记）、完整标签与多词搜索取交集，搜索可跨主机字段、分组路径、环境和标签。筛选跨目录平铺，不改变树的展开状态；管理器切换文件夹退出搜索与筛选。移除最后一个命中标签不会自动放宽条件。命令面板可搜备注但不直接展示备注，保留既有会话与已存主机优先级。
- **生产提醒。** 明确标记为生产的主机会在欢迎页、目录、命令面板、登录和指纹对话框、会话标签、窗口标题、终端和文件面板显示文字。对比分屏分别取各自主机的环境。已有批量命令预览继续展示目标环境并在提交前复核。临时直连无主机 ID，不继承同地址标记。
- **高风险文件操作。** [删除和受管编辑](../src/client/file-browser.js)、[上传覆盖](../src/client/transfer-dialog.js)在原有确认框中列出生产连接及远端目标，勾选核对后才允许继续删除、覆盖、重建或非原子回传。勾选仅对当前操作有效。上传跳过、下载和纯本地操作不要求此勾选。[重试冲突](../src/host/transfers.js)返回实际预览会话 ID，防止重连后用旧 ID 或当前焦点标签判断生产环境。这是客户端确认措施，不是远端权限控制，也不拦截终端命令。

**验证。** `node --test test/stage08-*.test.js test/transfers.test.js` 覆盖旧格式与异常数据、Unicode 标签、跨字段检索、命令面板输入法、生产与非生产确认、同标签重连后的冲突归属。隔离浏览器使用临时 SQLite、内存凭据和回环 ssh2/SFTP：三台测试主机验证组合空态、清除恢复、移除筛选标签和重载持久化。同地址同账号的生产与测试会话并排显示正确；生产删除未勾选时禁用，勾选后可用，取消重开恢复禁用，改为测试环境后不再要求勾选。未执行删除。关闭后活动会话、保存凭据与额外 exec 均为 0。未修改已安装插件，未做真实 DSH Desktop 或公网验收。

**全量回归。** `npm run build:client` 前后产物 SHA-256 一致。`node test/browser/build.mjs`、`npm run check` 和 `npm test` 均退出 0；599 项中 598 通过、0 失败，Windows 跳过 1 项 POSIX 执行位检查。

<a id="quick-connect"></a>

## 2026-12-30 · Stage 08.1 · 命令面板临时 SSH 直连

基线 `b76657f`。交付[第八站](roadmap.md#stage-08--服务器与连接管理)的新增入口，不代表第八站原始 12 项 / 37 条 AC 已全部验收。

- **选择目标。** [命令面板](../src/client/palette.js)保留已有结果的顺序，另列「临时直连」。浏览器和宿主共用[地址解析器](../src/shared/quick-connect.js)：ASCII 用户名和主机名、十进制 IPv4、带方括号的 IPv6；端口 1–65535，默认 22。拒绝 URL、内嵌密码、空白、非法端口及无括号 IPv6，不把地址交给 Shell 解析。
- **身份和信任。** [连接服务](../src/host/connections.js)接受 `POST /hosts/connect` 的 `quickTarget`、`password`、`attemptId`、`transferKey` 与可选 `challengeId`，不能混入主机 ID 或高级选项。只按输入的账号密码直连，不读取保存的凭据，不套用代理、跳板或额外 exec。已信任的密钥不匹配时阻止登录；未知密钥先返回指纹，确认前不向 SSH 服务器发送用户凭据。确认绑定账号、地址、端口和标签，10 分钟内单次使用，不写入 `known_hosts`。密钥变化或授权过期须重新核对。
- **会话边界。** [标签与重连](../src/client/app.js)仅保留非敏感目标描述，临时会话没有已存主机 ID。不写主机、最近连接、凭据或本机命令历史；这不改变远端 Shell 自身的历史策略。支持终端与 SFTP，重连需重新输入密码；传输重试按标签和目标隔离。受管外部编辑要求稳定主机 ID，临时标签不开放此操作。
- **复验。** `node --test test/stage08-quick-connect.test.js test/stage08-connections.test.js test/stage07-command-input.test.js` 覆盖解析、键盘与输入法、临时信任、已存连接兼容、认证失败、取消、传输隔离和命令历史。隔离浏览器使用临时 SQLite、内存凭据服务和本机 ssh2 服务器：从欢迎页和工作台打开面板，验证非法端口、取消登录、拒绝指纹、密码错误后重试。独立核对夹具公钥指纹，执行 `pwd` 返回 `/home/tester`，`exit` 后原标签重连获得新会话并保留主屏。关闭后会话、主机、已存指纹、凭据、本机历史请求与额外 exec 命令均为 0。未修改已安装插件，未做真实桌面或公网验收。

**全量回归。** `npm run build:client` 前后产物摘要一致；`node test/browser/build.mjs`、`npm run check`、`npm test` 退出 0。581 项中 580 通过、0 失败，Windows 跳过 1 项 POSIX 执行位检查。

<a id="terminal-quality"></a>

## 2026-12-29 · Stage 07.5 · 终端质量回放与输入法修复

基线 `e11594e`（07.4.5）。本批不增加偏好，也不勾选原始 AC；交付的是输入法缺陷修复和可重复回放。**19 项检查全过只代表下述隔离条件；真实桌面、真实系统输入法候选窗与 8 小时长稳仍未签收。**

### 已修复的行为

- **输入法预编辑。** [终端视图](../src/client/terminal-view.js)在组合期间把草稿显示为可见的 `.xd-term-preedit`，输入区保持透明，不再只靠隐藏 textarea 猜状态。[样式](../src/client/polish.css)给预编辑单独的背景、前景和层级。`compositionupdate` 替换草稿；`compositionstart` 清掉旧捕获。
- **失焦误提交。** 原实现于 `compositionend` 立即发送 `event.data`。Chromium 在失焦时先发带拼音草稿的 `compositionend`，再发 `blur`，所以未确认的 `zhong` 会进入 Shell。现改为同一任务内只记下待提交文本，延后一个任务发送；`blur`、组合中 `Escape`、后续组合开始和组件卸载都会取消待提交。合成输入结束后的 `input` 与定时器按同一文本去重，每次真实提交只发送一次；非组合回退输入仍可发送。失焦同时清空隐藏捕获区。
- **构建。** 重新生成 [client.js](../client.js)；连续两次 `npm run build:client` 的产出摘要一致。

### 可重复回放

[回放夹具](../test/browser/stage07-fixture.mjs)在临时数据目录启动真实 ShellDock 宿主服务、内存 vault、HTTP 与 headless Chromium（`zh-CN`、暗色、1600 × 1000）；只注入测试用 `window.__q7` 事件钩子。Chromium 通过全局 CDP 合成输入法事件，不读取桌面配置。[容器脚本](../test/browser/start-stage07-quality-container.sh)启动一次性 Alpine 3.22 OpenSSH 夹具，仅绑定 `127.0.0.1`；测试凭据 `root/quality` 只属于该容器。[回放脚本](../test/browser/verify-stage07-quality.mjs)按真实 SSH 会话逐项断言，失败时报告窗口、分屏、编码、序列与屏幕尾部；不可达端点默认 `SKIP`，`SD07_REQUIRE=1` 则失败。原始样本见[最终证据](evidence/stage07-quality-report.json)。

```sh
sh test/browser/start-stage07-quality-container.sh
SD07_REQUIRE=1 SD07_SOAK_MINUTES=1 SD07_REPORT=.tmp-stage07-quality/report.json node test/browser/verify-stage07-quality.mjs
```

最终回放环境：Windows 10.0.19045 x64、Node v24.22.3、Chrome 159.0.8154.113 headless、i5-13400（16 线程）、32 GiB、DPR 1；基线 `e11594e` 加本批未提交改动。远端为同机 Docker 内 Alpine 3.22（Linux 6.18.58.1-microsoft-standard-WSL2 x86_64）、Vim 9.1、tmux 3.5a、htop 3.4.1。**样本是隔离回环，不是公网 RTT 或真实 DSH Desktop 验收。**

### 实测结果（19/19 项通过）

| 场景 | 本次观察 |
| --- | --- |
| 中文输入法 | CDP 合成组合：预编辑有可见背景且位于分屏内；更新替换草稿；提交只发送一次；`Escape` 与失焦均不发送；中文提交保持原字；连续两次组合各提交一次。仅覆盖浏览器事件语义，不替代真实系统 IME 候选窗复验。 |
| 宽字符与 Emoji | 纯文本回显与 Vim 插入模式均往返 `A中😀B`；Vim 保存文件读回 UTF-8 `41e4b8adf09f9880420a`。 |
| top / htop / tmux | top、htop 出现进程/资源栏，`q` 后回到可输入 Shell。tmux 内中文输入成功；视口 1600 × 1000 → 1180 × 800 后 PTY 92 × 53 → 118 × 39，tmux 面板 92 × 52 → 118 × 38，宽度随响应式布局增大；恢复视口后 PTY 复原；`Ctrl-b d` 后会话仍存在。 |
| 快速输出 | `seq 1 40000` 起至看到尾部标记共 1462 ms；屏幕含 `40000` 与标记；其后持续输出中仍能输入，两次 `Ctrl+C` 取消后继续执行命令，无页面异常、仍为单分屏。 |
| 缩放重排 | 1600 × 1000 → 1120 × 720 时 PTY 92 × 53 → 110 × 34；含 `中文😀` 的历史仍在，无替换字符，恢复视口后网格复原。 |
| UTF-8 ↔ GB18030 | 切到 GB18030 并重连后新终端生效；键入 `中文GB` 的远端文件字节为 `d6d0cec44742`；远端发出 `中文😀GB` 的 GB18030 字节 `d6d0cec49439fc364742`，屏幕正确显示；切回 UTF-8、再次重连后中文输入输出恢复。 |
| 真实断线 | 容器内结束匹配 `sshd-session: root@pts` 的 Shell 会话子进程后，宿主活动终端归零、标签为 `disconnected`，旧画面仍保留断线前标记与历史；点行内「重新连接」出现新终端 ID，并可继续执行命令。 |
| 多会话与四分屏 | 逐个打开后共 10 会话/10 标签；当前标签拆为 4 分屏并新开 3 个 Shell（共 13 终端），4 个分屏均持续输出（1.5 s 内各自 `seq` 增 69–70），其余会话保持打开；高频输出下 4 个分屏在 `Ctrl+C` 后均可继续输入。 |

**输入处理延迟。** 升序取第 ⌈0.95 × N⌉ 项，原始逐次样本在证据 JSON；计时从键盘 `keydown` 被页面钩子捕获到经包装的 `fetch('/terminal/input')` 发出，不含网络 RTT、远端回显或绘制完成。

| 场景 | 样本 N | 超时 | P50 | P95 | 最慢 | 候选门槛 P95 ≤ 30 ms |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 空闲单分屏 | 100 | 0 | 0.3 ms | 0.5 ms | 1.1 ms | 本次隔离样本通过；门槛未冻结 |
| 10 会话、四分屏持续输出 | 100 | 0 | 0.3 ms | 7.5 ms | 85.7 ms | 本次隔离样本通过；最慢值明显高于 P95，不作尾延迟承诺 |

**断线与多分屏其他耗时。** 连续打开其余 9 会话的循环耗时 2302 ms（含每次固定等待，不是单会话连接延迟统计）。分屏焦点点击到 `data-focused=true` 6 次为 157.97–186.45 ms，含测试固定 90 ms 等待，样本少于 100，**不能直接对应发布门槛的会话切换 P95**。

**长稳只做了 1 分钟冒烟，不是 8 小时结论。** `SD07_SOAK_MINUTES=1` 在[停止四路负载后](../test/browser/verify-stage07-quality.mjs#L565-L577)保持 10 个会话、13 个终端，仅在活动分屏持续输出，每约 5 s 采样，共 11 次：Node RSS 141.8–152.9 MiB（起 142.2、末 152.9），堆 56.8–66.5 MiB，渲染进程 JS 堆 24.4–52.9 MiB，Node 活动句柄始终 24、活动请求 0，进程 CPU 1.1%–4.3%，终端始终 13、会话 10，终端 `seq` 合计 2308→3450，页面异常 0。8 键延迟探针的 P95 在 0.4–85.7 ms 间波动（8 个样本不足以作为输入门槛分位统计）。单次上升不能判定泄漏，也不能推断 8 小时趋势；8 小时内存/句柄/通道/CPU 与事件延迟曲线仍待测。

### 回归

`npm run check`、`npm test`、`npm run build:client` 与 `node test/browser/build.mjs` 均退出 0；`npm test` 559 项中 558 通过、0 失败、1 项 Windows 跳过 POSIX 执行位。新增回放为独立浏览器验证，不改变原始 AC 统计；真实桌面、系统输入法、8 小时长稳和公网条件仍按[发布门槛](release-gates.md)待验。

<a id="sftp-performance"></a>

## 2026-12-29 · Stage 07.4.1–07.4.5 · SFTP 文件性能专项

基线 `5ed745d`（07.4）。这五批是对既有文件功能的改进，不增加原始需求或桌面签收数。后续已完成 [07.5 终端质量专项](stage07-plan.md)。

### 已实现的行为和限制

- **07.4.1 · 传输。** [内核](../src/host/transfer-kernel.js)按 64 KiB 逻辑块并发收发，按偏移写入，处理短读、短写和乱序。共享池最多 64 块（4 MiB，不含 SSH 库、目录、清单或系统缓存）。同目录连续、无已知冲突且无潜在别名的单块文件最多 4 个并行。停止调度后等待在途块结束，完整文件才发布；已发布的其他文件不回滚。外部编辑回传保留原有版本和备份流程。
- **07.4.2 · 目录。** [缓存](../src/client/directory-cache.js)按 API 和会话隔离，同路径合并请求；每会话最多 24 份列表、合计 50,000 项。进入缓存目录仍向服务器核对；5 秒后切回面板或窗口可触发重验，60 秒后不再复用旧快照。文件变更、编辑回执和断线按范围失效。[通道池](../src/host/directory-channel.js)每个 SSH 客户端最多 2 路目录读取，只留 1 个空闲通道，60 秒释放；独立 SFTP 操作可让其提前释放。
- **07.4.3 · 首批与预取。** [后端](../src/host/directory-list.js)重叠 REALPATH 和 OPENDIR，按句柄逐批 READDIR；`/files/list?stream=1` 以 NDJSON 发送批次，旧 JSON 调用仍可用。最多并行探测 4 个链接；[客户端](../src/client/directory-stream.js)只有收到完整 `done` 帧才确认列表，断流不当成功。悬停或键盘聚焦 180 ms 后预取，父目录空闲 800 ms 尝试预取；每会话一次只预取一个目录，触发间隔至少 450 ms，可关闭。
- **07.4.4 · 浏览。** [视图](../src/client/directory-view.js)超过 96 项时只绘制可见行、前后缓冲及必要焦点行。新路径短暂冻结旧界面，等待超过 150 ms 再提示。手动刷新绕过缓存并保留已显示的完整列表，不让首批数据缩短滚动区。缓存、部分结果和旧事件不可用于写操作。
- **07.4.5 · 设置。** [自适应窗口](../src/host/transfer-window.js)按吞吐与响应调整。智能下载 8 路起、上限 32，上传 4 路起、上限 16。失败后缩窗，不自动重放结果未知的写入。兼容 / 保守 / 高速分别为 1 / 4 / 32 路；自定义各方向 1–64。启动时已限速的任务最多 4 路。[限速](../src/host/transfer-bandwidth.js)按方向在队列任务间共享，0 不限；取消会唤醒等待者。字节进度通知节流至每 250 ms 至多一次，逐项发布回执和终态不节流。新增 6 项，合计 44 项 / 5 组；允许完整旧版 v4 设置组，残缺组仍拒绝。

### 复测结果

**模拟高延迟，非公网测速。** 同一 2 MiB 随机文件，每次 READ 回调延迟 80 ms，分 32 块，由实际下载内核写至本机临时文件。三次均逐字节一致；计时为本次样本，不模拟链路带宽上限。

| 模式 | 峰值在途块 | 用时 | 吞吐 |
| --- | ---: | ---: | ---: |
| 兼容 | 1 | 2,997 ms | 683 KiB/s |
| 智能（默认） | 10 | 374 ms | 5,477 KiB/s |
| 高速 | 32 | 90 ms | 22,818 KiB/s |

目录使用实际控制器及路由，模拟每个 SFTP 操作延迟 80 ms。旧版等到全部完成才有列表。新版首批指控制器提供可见数据，不含网络建连及浏览器绘制；缓存命中同步返回，不等于屏幕零延迟。

| 场景 | 旧版完整 | 新版首批或缓存 | 新版完整核对 |
| --- | ---: | ---: | ---: |
| 首开 32 项 | 478 ms | 187 ms | 369 ms |
| 进入子目录 | 456 ms | 187 ms | 374 ms |
| 返回上级 | 468 ms | 同步命中（取整 0 ms） | 374 ms |
| 含 20 个软链接 | 936 ms | 189 ms | 661 ms |
| 6 批共 192 项 | 934 ms | 174 ms | 829 ms |

**隔离实测。** 本机真实 ssh2/SFTP 回环，随机 2,097,255 字节，上传和下载各 33 块，两端内容均与原始数据一致。浏览器 900 × 922，20,000 项列表顶部 / 中部 / 末尾分别挂载 17 / 26 / 16 行（含占位）。End 到 `log-19999`，刷新前后滚动位置同为 759,751 px，Home 返回 `log-00000`。返回再前进时缓存预览禁用新建，核对后恢复。选项中心保存自定义下载 6、上传 3、关闭预取后，隔离 SQLite 读回一致。

**回归。** `npm run build:client`、`node test/browser/build.mjs`、`npm run check`、`npm test` 均退出 0；559 项，558 通过、0 失败、1 项 Windows 跳过 POSIX 执行位。覆盖[传输管线](../test/transfer-pipeline.test.js)、[限速与旧库](../test/transfer-performance.test.js)、[流式响应](../test/directory-stream.test.js)、[缓存](../test/directory-cache.test.js)与[虚拟视图](../test/directory-view.test.js)。旅程 39 个分镜在 390、1366、2560 px 宽度下逐一切换通过。未跑全套历史浏览器脚本，未在真实 DSH Desktop 或用户服务器实测。

## 2026-12-29 · Stage 07.4 命令栏补全、编码、鼠标与快捷键

**本批已实现并通过隔离验证。后续文件性能专项见上。** 基线 `980f94f` 为已推送的 07.3；未修改安装中的插件和桌面端配置。

- [命令栏](../src/client/completion.js)只在当前输入框响应 Tab。候选由[补全服务](../src/host/completion.js)读取：路径走 SFTP，命令名在允许 exec 时用固定脚本读取 PATH 与 Bash 内建命令，不拼接用户文本；禁用或探测不可用时查常用 bin 目录。目录优先、隐藏项靠后，最多 2,000 条。草稿或会话变化后丢弃迟到响应。相对路径采用 OSC 7、当前分屏文件面板、SFTP 登录目录的顺序。
- [九种编码](../src/shared/terminal-keys.js)按连接固定；UTF-8 沿用原生路径，其余用 [iconv-lite 流式转换](../src/host/terminal-codec.js)。客户端采用服务器返回的连接快照，包括主机覆盖的 TERM、编码、退格与 Delete。普通/Alt 退格与请求的 PTY 擦除字节一致；Delete 只映射无修饰按键。
- [鼠标与菜单](../src/client/terminal-mouse.js)支持程序接管、Shift 旁路和选区操作。链接只允许 HTTP(S)，文件路径只能复制。传统 X10 报告严格校验六字节并绕过字符转码；SGR 1006 走普通 ASCII 输入队列。
- [快捷键策略](../src/shared/shortcuts.js)与[录制表](../src/client/shortcut-preferences.js)共用校验规则，保存与默认值的差异。窗口键立即应用；复制粘贴、右键动作和链接开关在下个终端应用。SQLite 共 **38 项 / 5 组**，旧布尔右键开关保留原行为，新库默认菜单。校验仍要求完整的历史版本键集；[备份测试](../test/stage07-input-settings.test.js)覆盖重开、旧值迁移与部分缺失拒绝。

### 本批验证（Windows，隔离宿主与临时数据库）

1. `npm run build:client`、`node test/browser/build.mjs`、`npm run check`、`npm test` 均退出 0。519 项中 518 通过、0 失败，跳过 1 项 Windows 不支持的 POSIX 执行位测试。
2. 真实回环 SSH/SFTP：`cat ./` 列出目录、普通及中文文件；含换行的名称显示为 `bad\u000afile` 且禁用。选中后草稿为 `cat ./中文\ name.txt `，Shell 收到 0 字节。回到 Shell 后依次按退格、Alt+退格、Delete、Tab，记录为 `08 1b 08 7f 09`。
3. 全局 UTF-8，测试主机覆盖 GBK。首屏 `d6 d0 ce c4` 显示“中文”，第二分屏发送 `echo 中文` 记录为 `65 63 68 6f 20 d6 d0 ce c4 0d`，首屏草稿保留。
4. 将右键从菜单改成忽略，已有分屏仍有菜单，新分屏不弹出。模拟程序开启 1000 / 1006 后收到 SGR 右键按下与释放，光标变为竖线，Shift+右键恢复本地菜单。
5. 查找录制拒绝 Ctrl+C、对 Ctrl+Shift+C 提示与复制冲突；取消后绑定 Ctrl+Shift+G，当场可打开查找，输入字节不变。粘贴改成 F8，用空剪贴板替身验证已有两路仍响应 Ctrl+Shift+V，新建第三路响应 F8。
6. [开发旅程](shelldock-journey.html#stage-07)第七站 12 帧；07–15 共 36 帧在 2560 / 1366 / 390 px 逐帧检查，切换、状态文字和页面横向布局通过。仍为 139 项原始需求、421 条 AC。

**未验与限制**：非真实 DSH Desktop 验收，未跑存量完整浏览器套件。PTY 单测验证了请求参数，回环服务端未读出 `VERASE`，实际远端 `stty -a` 需补验。尚无可可靠关联焦点 Shell 的 PID → 工作目录查询；OSC 7 缺失时文件面板目录可能与 Shell 不同。真实 Vim / tmux、系统浏览器跳转、macOS Option、输入法候选框及长稳留待专项。

## 2026-12-29 · Stage 07.3 终端排版、独立缩放与配色

**按现行路线实现，浏览器回环通过，真实 Desktop 待验。** 后续 07.4 见上。基础提交 `48ac121` 已包含 07.2 和文件地址栏面包屑默认值；既有完整路径偏好不覆盖。

- [外观面板](../src/client/terminal-preferences.js)仅在本窗口预览显示项，关闭丢弃未提交的更改；保存后同步。按常用候选检测本机等宽字体，不要求系统列出全部字体。默认 13.5 px、自然行高、字重 400、连字关；切换颜色保留各分屏缩放，提交字体改变后复位。
- [显示样式](../src/client/terminal-display.js)统一生成六套配色、16 色样例与终端变量。默认固定 Quiet Harbor Dark，跟随时可分别选浅、深色；编辑非当前外观不切换工作台。标准与亮色 SGR 随主题更新，显式 256 色索引和真彩不改写。
- [只读本机主题接口](../src/host/terminal-themes.js) `GET /terminal-themes` 只扫描当前数据目录的 `themes/`，最多 256 个非隐藏普通文件、每个不超过 64 KiB。不递归，不执行 Ghostty 指令。只返回配色和文件标识，完整格式见[使用说明](../README.md)。文件不可读、缺少色项或删除后回退；再次打开选项可刷新。
- [终端视图](../src/client/terminal-view.js)以网格探针测量字号和行高，向原 PTY 请求尺寸调整。[主屏重排](../src/client/terminal-core.js)不跨硬换行合并；回滚仍以 4,000 行为限，备用屏按应用重绘。字形组合、宽字符、缩放和还原见[网格测试](../test/stage07-grid.test.js)。
- [设置](../src/shared/settings.js)新增 8 键，复用 `terminal.followAppearance`，共 32 项 / 5 组。schema 4 兼容两套完整旧清单：07.2 可缺整组 8 键，更早的版本还缺命令栏与历史入口两键。缺失组内部分键或原必需键仍拒绝；[回归用例](../test/stage07-display-settings.test.js)覆盖重开、校验与旧备份。

**验证记录（Windows，隔离数据库和回环 SSH，不使用真实用户主机）**

1. `npm run build:client`、`node test/browser/build.mjs`、`npm run check`、`npm test` 均退出 0。494 项中 493 通过、0 失败，1 项平台跳过（POSIX 执行位）。
2. 新建文件页显示面包屑，可切回路径输入。两个分屏初始均为 13.5 px，单屏放大后为 13.5 / 14.5 px；预览 17.5 px、1.3 倍行高、600 字重和连字，两屏行高与光标均 26 px，Esc 还原原缩放。字号 59 不可保存。
3. 固定 Deep Ocean，跟随模式下只预览非当前的 Midnight；当前外观选 Paper，再关闭跟随，恢复 Deep Ocean。保存 16 px 后新开第三屏继承。中文与 🙂 各占两列；真彩 `rgb(3, 4, 5)` 在本机示例配色切换时不变，亮色 SGR 随之变化。
4. 三路 Shell 应用明暗与模拟系统明暗切换均同步，未重建连接，远端输入计数 `[0,0,0]`，原输出标记仍在。重新加载后跟随偏好保留，六套内置和一套本机配色均逐项核对。390 px 选项窗无横向溢出。[旅程](shelldock-journey.html#stage-07)第七站 9 帧、07–15 共 33 帧在 2560 / 1366 / 390 px 检查通过。

**边界**：非真实 DSH Desktop 签收。字体建议不是完整系统字体枚举，实际连字取决于字体；不同系统字体与缩放、中文输入法候选框、Vim 等交互程序和持续大输出仍需专项复验。

## 2026-12-29 · Stage 07.2 分屏草稿、命令历史与粘贴保护

**按修订范围实现，隔离回环通过，真实 Desktop 待验。** 后续 [07.3 字体、配色与阅读](stage07-plan.md) 见上。

- [命令栏](../src/client/command-bar.js)把草稿、展开状态和本次敏感标记放在分屏内存中，不写入设置。只有终端写入成功才清除对应版本的草稿；等待期间修改的内容不被旧回执清空。写入成功不等于远端执行成功。
- [输入预览](../src/client/input-review.js)统一处理命令栏粘贴、发送及 Shell 粘贴。多行先预览，默认聚焦取消；命令栏的「放入草稿」不执行。拦截危险控制字符；确认和排队写入前复核会话、主机、分屏、通道、角色和目标提示。
- [历史面板](../src/client/command-history.js)在本机搜索，回车只填入。[历史服务](../src/host/history.js)通过连接识别主机，用 SQLite 按需建表，每台最多 500 条 / 2 MiB，最多收藏 100 条。只记录命令栏发送的合规单行文本；不记录原始按键、多行、前导空白、标为敏感或命中[过滤规则](../src/shared/history.js)的命令。规则无法识别所有私密内容，建议主动关闭记录或标记敏感。清空只影响当前主机本机记录和收藏，不改远端与旧整库备份。
- 远端历史按主机选择启用，仅用 SFTP 读取 `.bash_history`、`.zsh_history` 各末尾最多 128 KiB，每条连接共享一次尝试。只保留连接内缓存，不把远端列表写入库；主动填入并发送的命令按本机规则处理。修改主机地址、端口或账号撤销读取授权。
- [设置](../src/shared/settings.js)由 22 项扩为 24 项，新增两个显示开关，与按主机记录/远端授权分开。旧版 v4 备份允许同时缺这两个新键，使用默认值恢复；仅缺一个或缺其他既有键仍拒绝。

**本轮验证**

1. Windows 下构建客户端与浏览器夹具，`npm run check` 和 `npm test` 退出 0：472 项中 471 通过、0 失败、1 项 Windows 平台跳过（POSIX 执行位）。新增[输入与目标](../test/stage07-command-input.test.js)、[历史存储](../test/stage07-history-store.test.js)、[面板逻辑](../test/stage07-history-ui.test.js)、[设置兼容](../test/stage07-command-settings.test.js)共 19 项。
2. 隔离浏览器、临时库、两个主机条目和三路回环 SSH：切回时左右草稿分别保留；历史选词未写入 Shell，标为敏感或关闭记录的命令未出现。第二主机初始为空。Bash / Zsh 样本从未授权的 0 次读取变为开启后的 2 次，再开面板不增加，重连后共 4 次；敏感样本未展示。
3. 多行放入草稿、取消发送、取消 Shell 粘贴均没有增加远端输入；确认发送只写入一次，末尾已有换行时不追加空命令。最终构建复测 `Shift+Enter` 换行、`Ctrl+Enter` 预览，发送后仍能在多行框继续输入。未使用真实主机或用户数据库，未验证真实 Desktop、macOS 或交互程序兼容性。

## 2026-12-29 · Stage 07.1 终端查找与可靠性复核

**已实现，隔离验证通过；不等于成品桌面签收。**

- [终端查找](../src/client/terminal-search.js)按当前 VT 屏幕行及最多 4,000 行回滚做字面匹配。已冻结的行缓存命中位置，活动行重新匹配；切换备用屏不混入主屏历史。按行查找，不做正则或跨行拼接。查找词只存在分屏内存，不发送到 SSH。
- [浏览器工作台](../src/client/app.js)优先处理当前分屏查找，其次才处理全屏与 Shell 的 `Esc`。进入全屏临时显示全部分屏，退出恢复放大状态，不主动退出宿主原有的系统全屏。
- **切换会话**：点击标签或搜索结果中的会话后，等目标分屏的 Shell 可写再聚焦终端光标，不把输入发给对比终端。重复点击当前标签也能从底部命令框返回；方向键浏览标签时保留标签焦点。
- [恢复复核](release-gates.md)使用同版本临时库。在线恢复确认锁定具体快照和摘要；未登记文件不冒充已登记备份。多目标命令预览出现失效目标时整批停止，最终发送前再次核对选中的会话、分屏、通道和显示身份。

**切换焦点实测**：两台回环测试主机、三路 Shell。第二台输入 `two`，点回第一台后直接输入 `paneB`，三路分别只收到空串、`paneB`、`two`。另验 F6 后重选、左侧搜索结果切换、方向键浏览，以及等待期间主动聚焦搜索框不被打断。

**回环 SSH 实测**：生产客户端 + 隔离插槽宿主 + `ssh2` 测试服务。两个分屏各输出 180 行，分别查 `alpha-[42]`、`BETA`。第一屏显示 `5 / 6` 时追加 128 行，视口首行仍为 `data 104`、命中仍为第 122 行；点新输出提示返回底部。切屏后分别停在 `4 / 6` 和 `5 / 6`。查找、切换、关闭期间两路 Shell 收到的输入字节数均为 0；关闭后再按 `Esc`，只有焦点屏收到 1 字节。另验选区带入、大小写、全词、空白页退出及放大状态还原。

**验证范围**：Windows / Node.js v24.22.3，`npm run build:client`、`npm run check`、`npm test` 成功，453 项中 452 通过、0 失败、1 跳过（Windows 不支持 POSIX 执行位）。[查找回归](../test/stage07-terminal-search.test.js)含容量淘汰、ANSI、宽字符和重放；[发送回归](../test/stage07-targets.test.js)和[会话回归](../test/stage06-sessions.test.js)覆盖焦点变化与全屏所有权。双页面仅验证应用内全屏，浏览器未进入系统全屏。未运行完整浏览器套件、真实 DSH Desktop 双窗口、Vim 或 8 小时长稳。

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

路线修订时（07.1 开发前）在 Windows、Node.js v24.22.3 运行 `npm run check` 和 `npm test`，均退出 0：434 项中 433 通过、0 失败、1 跳过（POSIX 执行位）。未重跑插件浏览器套件或做新版 DSH Desktop 签收。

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
| 工作台与设置 | [client.js](../client.js)（由 [ext.js](../src/client/ext.js) 与 [app.js](../src/client/app.js) 构建）：DSH 侧栏与独立主区、顶部会话、服务器导航、五项工具与底部监控、可拖动或用键盘调节的分隔条、[**44 项 / 5 组设置**](../src/shared/settings.js)分组保存（每项都有消费方与即时、下一连接/终端/传输或下次打开文件生效的时点）、布局/偏好 SQLite 恢复、保存失败保留草稿与旧值、冷启动坏值逐键回退并显示全部恢复警告、后台新标签与关闭确认。每窗口标签/活动会话经同页重挂载保留，切回聊天不丢；跨浏览器窗口计数隔离、选中强调与焦点分离。管理器自动关闭将焦点严格归还原触发按钮。支持会话内分屏和跨会话对比。只持久化服务器栏宽度、工具宽度、终端高度、当前工具及两侧显隐。无效旧布局重置为默认值，不转换旧槽位。 |
| 键盘与可访问性 | 页头提供 `命令面板`、`选项中心` 与 `更多操作`；帮助和存储管理收在更多菜单内；选项/存储管理弹窗拦截焦点、Esc 关闭并归还焦点；状态点具可访问名称；深/浅色焦点环与字段对比度在隔离 Chrome 实测达标。终端内普通 `Tab` 仍发补全给 Shell，`F6` 只离开键盘捕获并聚焦命令输入框，不发送输入。 |
| 会话标签 | 无活动会话时可返回欢迎页，空白标签不计入会话数。支持拖动排序、临时重命名、复制、断开、重连和关闭。断开后末屏只读，重连保留名称、分屏布局与主屏历史，但建立新 Shell，不迁移备用屏。分屏 × 只关该屏，标签 × 关闭整个会话，多分屏时先确认。[SSH 保活](../src/host/keepalive.js) 逐跳独立，默认 30 秒，可设 0–3600 秒（0 关闭），连续三轮超时主动断开。 |
| 交互终端 | [terminal.js](../src/host/terminal.js)、[terminal-view.js](../src/client/terminal-view.js)、[terminal-core.js](../src/client/terminal-core.js)：真实 SSH PTY、输入/输出流、自适应尺寸、滚动、ANSI 颜色与控制序列、命令栏；编码和退格、Delete 映射在新连接生效，光标形状、右键操作和复制粘贴键在新终端生效，当前终端不重建；在连接关闭时回收。 |
| 远端文件管理（04.1–04.7） | [file-browser.js](../src/client/file-browser.js)、[upload-source.js](../src/client/upload-source.js)、[file-browser.css](../src/client/file-browser.css)、[transfer-dialog.js](../src/client/transfer-dialog.js)、[api-remote.js](../src/host/api-remote.js)：按会话隔离的双栏 SFTP 浏览与地址栏、五列排序、中文/英文类型标签、当前目录非递归筛选；表/空目录/目录树右键新建文件与文件夹、F2 或菜单重命名，以及确认后普通 SFTP 递归删除、进度、取消未发请求与部分失败通知。目录链接只删链接自身；删除调度每连接最多 16 个活动请求。04.4 增加上传前逐项冲突说明、覆盖/跳过/取消决策及失败重试的实时重检。04.5 接入原生文件选择、拖放、剪贴板与只读目录句柄递归上传，保留显式空目录及所选相对范围，展示私有暂存/原始分块/已接受任务进度，支持协作取消、部分失败明细与不误报的终态提示；文件夹句柄不可用时回退到 `webkitdirectory` 枚举。04.6 接入标准下载、每次询问/另选本机目录、右键另存、逐项覆盖/跳过、真实目录树与空目录下载；进度/速度/ETA、取消终态、断线禁止原因与同标签重连重试回到全局传输页，完成下载可按任务 ID 打开或在文件夹中定位，打开失败保留可见错误及定位退路。隐藏工具页保留同一任务状态，不等于跨进程恢复。04.7 增加单个远端文件的右键「用外部编辑器打开」、外部编辑中的文件表状态标记与会话操作区（覆盖远端/重新载入并确认、重试、结束编辑、再次清理）。详见 [04.1–04.7 证据与边界](stage04-status.md)。 |
| 外置编辑器（04.7 · EXT-01） | [external-editor.js](../src/host/external-editor.js)（复用 [external-editor-probe.js](../src/host/external-editor-probe.js) 的副本/启动/指纹/保存检测/清理原语与 [transfer-kernel.js](../src/host/transfer-kernel.js) 的 64 KiB 流式内核）、[api-remote.js](../src/host/api-remote.js) 的 `POST /editor/open`、`GET /editor/list`、`POST /editor/action`、[file-browser.js](../src/client/file-browser.js) 的入口/状态面板/确认框：经当前会话 SFTP 读入 `shelldock-editor-` 私有临时目录同名副本（≤2 MiB、合法 UTF-8、无 NUL），按 `editor.program`/`editor.arguments` 以 argv 列表、无 shell、detached 启动（留空＝Windows `notepad.exe` / macOS `open` / Linux `xdg-open`，模板不含 `{file}` 时把副本路径追加到末尾）；同连接归属（同标签）同远端路径复用现有会话，不二次启动；文件夹/多选/软链接与非普通文件在入口拒绝并说明原因。保存检测已由 LINK-03 的父目录监听、指纹复核和可配置防抖取代，回传前实时读取远端与基线比对，一致才写隐藏临时部件并发布覆盖原路径，成功后更新基线与时间并继续观察；仅 mtime 变化不触发。远端已变或已删进入冲突：不覆盖远端、不删本地副本，现按 LINK-04 先预览，再选择覆盖、重载或另存。回传失败具名 state，保留副本与会话，可能遗留的远端临时件须对账清理；重试前重新比对（已变转冲突）；断线时说明原因并禁用重试，同标签重连后按连接归属重绑定。结束编辑清理临时目录并如实报告 `removed` 或占用等原因，「再次清理」可重试；主窗隐藏、切换工具页或页面重挂载都不结束会话与外部编辑器进程。仅本次浏览目录期间新确认的回传会让对应文件的修改时间变色；手动刷新、切换目录或重新进入文件页即恢复原色。文件页保留等待保存、回传中、冲突、失败和待清理等提示；在「传输 → 外部编辑 · 当前连接」查看现有会话的最近同步记录、结束编辑、管理副本和备份。**不交付**内置编辑器、多标签、ShellDock 自己的未保存三选提示；隔离验证用 Node 脚本充当外部编辑器，未做真实记事本窗口的人工编辑保存，也未做最终 DSH Desktop 人工签收。 |
| 外置编辑器设置（Stage 05 · LINK-01 修订口径） | [local-files.js](../src/host/local-files.js) 新增 `isLocalProgram` / `listLocalPrograms`，[api.js](../src/host/api.js) 提供已认证 `GET /local-programs`：只列宿主目录与 Windows 普通 `.exe`（后缀不区分大小写）元数据，不读取/上传文件正文，不合格普通文件明确拒绝；不验证可执行文件格式或签名。[app.js](../src/client/app.js) 的“外部编辑器程序”行保留手填，并加“浏览…”“恢复默认”：“浏览…”打开[宿主程序选择器](../src/client/program-picker.js)，通过 `GET /local-program-locations` 独立加载盘符和常用位置。Windows 可从地址栏左侧下拉框切盘、点快捷盘符，或输入 `D:` 回车到根目录。即使旧宿主未提供盘符接口或只识别到一个盘，仍可手动选择其他盘符，未确认的盘符单独标注，访问成功后纳入本次浏览记录。支持刷新位置、前进/后退/上一级、按名称筛选当前列表、粘贴带双引号的 Windows 程序路径。路径错误时保留上一目录。选择只改草稿，恢复默认只清程序并保留 `editor.arguments`；保存后写入 SQLite 对下一次打开生效，不重启已开会话，Esc 只关选择器并归还焦点，包含 520px 窄屏适配。[external-editor.js](../src/host/external-editor.js) 将找不到程序、无权限/策略、不是程序、启动确认超时及未知启动错误映射为指回浏览/恢复默认的可理解提示，不泄露原始错误；失败仍清理临时目录、不建会话。设置说明、右键标题、打开/复用提示与会话面板均说明程序在运行 DSH 的宿主电脑而非浏览器设备，启动成功只表示交付副本并开始监看，不保证回传；未同步副本保留。**范围修订：**不实现预设、自动发现或平台禁用说明，不把原 LINK-01 预设条款记为通过；真实记事本人工保存与最终 DSH Desktop 签收未做。证据与边界见 [Stage 05 状态](stage05-status.md)。 |
| 受管工作副本与映射（Stage 05 · LINK-02） | [managed-workspace.js](../src/host/managed-workspace.js)、[storage.js](../src/host/storage.js)、[external-editor.js](../src/host/external-editor.js)、[api.js](../src/host/api.js)：默认在应用数据 `store.dir/workspaces` 保存受管副本；根带所有权标记并仅当前宿主用户可访问。以已保存连接内部 UUID 与规范化远端绝对路径确定性映射到独立槽，保存原路径、类型、符号链接原目标与解析目标；拒绝 `..`、盘符/UNC、NUL 与超长远端路径，Windows 保留名等不可表示本地基名采用确定性哈希名。新副本独占创建并校验，预置同名文件、指向外部的链接/联接点、外来槽或损坏/错误所有权不覆盖；校验上传或重新载入后更新 SQLite 基线，明确清除后仅标副本移除、保留映射；启动失败不删除已有脏副本，重开按 LINK-07 核对。 见 [LINK-02 验收](stage05-link02-acceptance.md)。 |
| 保存即回传（Stage 05 · LINK-03） | [监听器](../src/host/local-save-watcher.js)只检查已交接副本，兼容直接写入和临时文件改名。设置 → 传输 → 自动回传防抖（`editor.debounceMs`，默认 500 毫秒，范围 100–5000），对新映射生效。多标签共享同一映射的上传队列；若上传时再次保存，完成后只核对最新版本。提示“本地缺失”时请将文件保存回原位置，不会自动删除远端。见 [LINK-03 验收](stage05-link03-acceptance.md)。 |
| 冲突处理（Stage 05 · LINK-04） | 当远端内容变化、删除或链接改指时暂停回传。用「查看差异 / 处理冲突」比较双方与上次基线，确认覆盖前备份当前远端，重载前备份已保存的本地文件，另存副本不改远端或基线。请在重载后刷新外部编辑器，未落盘缓冲不在备份内。「定位备份」可在宿主电脑找到最近一份，独立文件保存在私有工作区 `conflicts/`，结束编辑不删除。见 [LINK-04 验收](stage05-link04-acceptance.md)。 |
| 断线与重试（Stage 05 · LINK-05） | 正在监看的文件断网后可继续保存。重连同一已保存连接，先核对远端：已收到就不再传，仍是旧版只补传最后一次保存，出现其他版本则暂停并提示冲突。只读或认证失败需处理后手动重试。结束未同步的编辑会保留受管副本和待上传记录；重开按内容核对，不恢复编辑器未保存的缓冲。见 [LINK-05 验收](stage05-link05-acceptance.md)。 |
| 安全回传与前版（Stage 05 · LINK-06） | 替换前将远端原件分块存入宿主私有 SQLite，校验完整 SHA-256。选择「另存远端前版」可取回独立文件，不覆盖受管副本或服务器。未确认的备份受保护，同步成功且无待办后保留最近一版。若检测到禁止入库的凭据或备份失败，会停止写入。见 [LINK-06 验收](stage05-link06-acceptance.md)。 |
| 同步详情与恢复（Stage 05 · LINK-07） | 查看连接、路径、代次及两侧摘要。「结束监视」保留受管副本，不关闭外部程序。异常退出后重开同一连接和文件，已收到就不重传，仍是旧版则恢复可重试的保存，有分歧先比较。「清除本地副本」只删登记文件及可回收备份；未同步还须确认放弃。见 [LINK-07 验收](stage05-link07-acceptance.md)。 |
| SFTP 与传输 | [transfers.js](../src/host/transfers.js)、[transfer-kernel.js](../src/host/transfer-kernel.js)、[tools.js](../src/client/tools.js)：上传与下载执行改为统一 64 KiB 流式分块内核，临时部件完成后发布，不再调用 `fastPut` / `fastGet`；旧 HTTP 适配只转到同一内核。覆盖替换同类同名文件，跳过保留旧文件，同名目录合并且保留目标专有内容，类型不符明确失败不替换；失败重试重新预检当前目标。队列可选 1/2/3/4 个并发、默认 2，保存即时生效，限制的是独立任务；单个任务内部的并发与分块策略见 [SFTP 性能专项](#sftp-performance)。工具页保留队列读取、取消、带冲突重检的重试、跳过/失败计数及完成下载的保存入口；关闭确认会统计并停止目标会话的排队/运行传输，不影响其它会话。04.5 已将完整上传交互接入该内核：上传选择取消零传输，分块写入隐藏临时件并在关闭/发布前检查协作取消，取消不会误发布目标；权限拒绝等失败逐项展示，提交结果未知不冒充成功。04.6 已在同一内核交付下载完整形态与传输队列收口：新增默认目录/每次询问两项设置（04.7 又加入 `editor.program`、`editor.arguments`，LINK-03 加入 `editor.debounceMs`），保存位置在确认前不创建；私有暂存与发布边界同样保护本机目标，取消排队项不启动、取消活动下载不发布，失败/取消项在同标签重连后重试并重新预检。04.7 的外部编辑器回传复用同一内核：先把本地副本按 64 KiB 分块写入远端私有临时部件，再发布覆盖原路径，尽可能保留 mode 与属主，不新增并行分片或断点续传。工具页保留状态、进度与速度/ETA 跨隐藏恢复，不宣称跨重启磁盘恢复。 |
| 监控与诊断 | [monitor.js](../src/host/monitor.js)、[monitor-view.js](../src/client/monitor-view.js)、[api-remote.js](../src/host/api-remote.js)：**新建与导入连接的 exec 默认开启**，已存连接缺少有效授权时关闭。可在「连接编辑器 → exec 通道」按主机关闭，新建连接或重连生效。关闭不影响终端、SFTP 和保活。启用后提供真实 Linux /proc 采集的 CPU、内存、网络；远端进程、连接与快捷命令；非 Linux/不可用有降级提示。 |
| 存储管理 | [storage.js](../src/host/storage.js)、storage-secrets/sync-crypto、[api-storage.js](../src/host/api-storage.js)、[storage-view.js](../src/client/storage-view.js)：SQLite WAL/FULL、单一 schema 4（只接受同版本存档及备份）、VACUUM INTO 备份/校验/恢复、配额查询/设置与淘汰、秘密扫描/审计导出、整体密文信封。页头「更多操作 → 存储管理」打开独立对话框，不增加工具页；真实浏览器已验证键盘进入/退出；在重启后的真实 desktop 中由界面实际创建备份、校验所选备份且整体完整性通过（blobs 3 / backups 1）；恢复、真实长时间配额压力与掉电仍不宣称全签收。 |

**尚未交付的边界**：跨窗口迁移尚未交付。隧道页仍为占位；托管密钥库、代理认证、应用级托盘与退出编排不在当前交付范围（SET-05/3 明确不交付）。存储同步仅提供单次加密工具，未交付解密应用或网络同步流程。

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
