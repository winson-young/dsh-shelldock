# Stage 05 · LINK-02 验收证据 — 隔离受管工作副本与映射

**2026-12-28。** 本记录只覆盖[原始需求目录](requirements/catalog.json)中的 LINK-02（3 条原始 AC）。不增改原始条款，不把本批次外推为 LINK-03–07 已完成；最终 DSH Desktop 成品签收仍不计入。

## 范围与实现

- [managed-workspace.js](../src/host/managed-workspace.js) 新增宿主侧受管工作区：默认根为 `store.dir/workspaces`（宿主应用数据下），也可经 `createManagedWorkspace({ root })` 或 `createApiHandler({ workspaceRoot })` 指定。根目录必须带格式/版本/当前存档 `ownerToken` 的所有权标记；非本应用内容、错误所有权标记、外来文件、链接或联接点均拒绝，不覆盖、不跟随。
- [storage.js](../src/host/storage.js) 只增加 `workspace_mappings` 表及索引，不改既有 schema 版本。行保存身份、原始与规范化路径、类型、符号链接目标与解析目标、本地相对路径、基线与副本呈现状态；不保存文件正文、凭据或私钥。
- [connections.js](../src/host/connections.js) 对外提供 `getSessionHostId(sessionId)`（会话所属已保存连接的内部 host UUID），[api.js](../src/host/api.js) 默认把 SQLite 与连接服务接入受管工作区，不注测试替身才使用。
- [external-editor.js](../src/host/external-editor.js) 的打开流程默认经 `workspace.prepareCopy` 创建/复用受管副本；验证上传或重新载入后更新持久基线，明确结束并成功清副本后仅释放副本状态，保留映射与基线。已有本地修改在启动失败时不被当作本次新副本删除；复用的脏候选不因重开自动上传。

## 原始 AC 对应证据

| 原始 AC | 实现与可复核证据 | 结论 |
| --- | --- | --- |
| AC1 两台身份不同的连接打开同一远端路径：本地路径、基线、上传目标不串；同主机同路径重开复用副本 | 保存连接 UUID 经规范化后参与 `SHA-256(connectionId + NUL + canonicalPath)`；槽位是 `connections/<UUID>/<id前32位>/<安全文件名>`。不同 UUID 必然不同槽与映射键；同一 UUID 与规范化路径重复解析同一行与同一槽。**服务测试**：两套 FakeSftp 各持不同内容打开 `/remote/note.txt`；分别写 `LOCAL-A-only-saved` / `LOCAL-B-only-saved`，分别验证上传完成且仅 A 目标收到 A 字节、B 目标收到 B 字节，各自 SQLite 基线等于各自新哈希；换标签 S3 仍属 A，复用 A 的本地路径与已保存候选，不读 B，也不退回打开时旧基线。**生产 API 测试**：不注入 editor，经真实 `createApiHandler`/临时 SQLite/Node 编辑器脚本打开并保存，检查默认响应不泄露本地路径、副本位于受管根下、远端与持久基线随校验上传更新；结束只清副本。见 [外置编辑器服务测试](../test/external-editor.test.js) 的 `LINK-02 service` 组、[HTTP 路由测试](../test/editor-routes.test.js) 的 `LINK-02 production API`。 | 通过（自动化） |
| AC2 `../../`、绝对注入、UNC、Windows 保留名、超长 UTF-8 样本：路径留在受管根内且映射稳定 | 远端路径仅接受以单个 `/` 开头的 POSIX 绝对路径；`..` 段、盘符 `C:/…`、UNC `//…`、多余根斜杠、NUL、相对路径、空路径、文件尾斜杠及超 32 KiB UTF-8 字节的原始路径明确拒绝，不落盘。普通点段/重复斜杠规范化后保存 canonical 和原始拼写。Windows 不可表示基名（`CON`、`NUL.txt`、`COM1.log`、`LPT².txt`、`conin$`、含 `:?*`/控制字符、尾随点空格、超过本地字节限制等）改用确定性的 `file-<路径哈希前32位>.bin`，映射仍位于哈希槽内；UTF-8 正常名称保留可读基名。**样本单测**覆盖上述规则、32767/32768 字节边界与确定性；**真实文件系统单测**确认哈希槽、最大长度 UTF-8 样本的本地文件在根内，以及符号链接映射稳定保留原路径、原始目标和解析目标。见 [受管工作区测试](../test/managed-workspace.test.js)。 | 通过（自动化） |
| AC3 本地预置同名文件/符号链接指向外部时不被覆盖或带出；权限仅当前用户；日志不含正文/密码 | 新副本先检查整段目标目录和槽位的 `lstat` 类型，再以 `wx` 独占创建、回读哈希与大小，校验后才写基线。无本映射记录的已有文件/目录、符号链接/联接点、外来槽目录、非空未登记目录、损坏标记或其它存档所有权均 fail closed，原内容不动。已有本应用副本复用或保留；远端已变且本地不同报 `WORKSPACE_REMOTE_CHANGED`，双方保留。**真实目录/Windows ACL 测试**验证预置普通文件、指向根外的 junction、外来根、跨存档 marker、损坏 marker 和权限保护失败时拒写且不覆盖；根由当前存档拥有，副本创建后只当前用户访问（POSIX 文件 0600、目录 0700）。**隐私测试**让托管基线/释放持久化抛错，记录 logger.warn 并做包含真实正文、凭据、原始错误、本地绝对路径及根路径的写/上传/结束流程；日志仅两条固定通用警告，均不包含这些敏感值。见 [受管工作区测试](../test/managed-workspace.test.js)、[外置编辑器服务测试](../test/external-editor.test.js) 的 service 与日志隐私组。 | 通过（自动化） |

## 验证记录与边界

- 最终全量 `npm test`：**304 项，303 通过，0 失败，1 项平台相关跳过**。跳过的是 Windows NTFS 不保留 POSIX 执行位的 LINK-01 候选实测；LINK-02 的 Windows ACL/目录隔离测试实际运行。
- 定向回归通过：`npm run check`；`node --test test/managed-workspace.test.js test/external-editor.test.js test/editor-routes.test.js test/stage03-exec.test.js`。全量首次回归暴露未传 `store` 的纯协议测试被误要求建工作区；[API 入口](../src/host/api.js) 已改为仅注入的无存储测试保留空工作区，生产传入 store 时绝不静默降级，随后全量通过。
- 本批新增/加强自动化共覆盖 LINK-02 的宿主单元/真实文件系统/真实 SQLite、外置编辑器服务加入、以及默认生产 API；未新增用户界面、浏览器交互或真实记事本流程。LINK-02 是副本隔离与映射持久化底座，不把已有的普通外部编辑监看、回传当成 LINK-03–07 的完整验收：队列代次、远端冲突三路、离线状态机、原子属性保留、内容寻址备份与崩溃恢复仍分别待对应批次实现与签收。
- 未做跨机器/跨宿主目录共享的真实 SSH 回归、真实掉电/进程崩溃恢复或最终桌面人工签收。Windows ACL 由本机用户保护测试与真实受管根检查支持；不宣称验证了每个可能的远程 ACL/SELinux/xattr 场景（属于 LINK-06 后续范围）。
