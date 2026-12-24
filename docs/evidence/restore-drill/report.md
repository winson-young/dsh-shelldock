# R12 ShellDock 恢复演练报告（真实数据严格只读）

- 执行角色：`restore-drill`（共享任务 `task-1`）。
- 最终演练时间：2026-12-24 18:44:51 UTC（本机 2026-12-25 02:44:51）；最终证据以该轮为准。
- 结论：**隔离副本上的恢复、跨进程持久化、按 ID 恢复、确认/校验、失败保护均可复现通过；真实数据库、真实备份及凭据未改，未用真实 SSH 连接或凭据。** 独立断言 **68/68 通过**。
- 重要限定：验证的是**生产 `OpenShellDockStore`/`restoreLatestValidBackup` + 生产 `handleStorageApi` HTTP 适配器**，在本地临时端口、隔离目录中运行，不是对真实桌面逐一按钮点测。没有替用户执行真实恢复。

## 1. 安全边界与实际写入范围

- 真实 `DSH_HOME=C:\Users\lenovo\.dsh`、真实 DB `C:\Users\lenovo\.dsh\data\shelldock\shelldock.db` 及真实 `backups/` 仅只读查看/复制；未停止、关闭或重启 DSH，未发真实恢复请求。
- 所有写入仅在 `D:\Projects\dsh-shelldock\.tmp-tools\r12-restore-drill\`：输入副本、快照、各场景 `runs/<name>/home/...`、合成锁及证据。未改 `src/**`；未用真实凭据，未打开 SSH 网络连接。
- **真实备份被修改的字段：无。真实 DB 表/行被修改：无。** 所有恢复、重开、新建备份、隔离目录、审计及“损坏”注入均发生在隔离副本。
- 两次纯读取指纹：`evidence/real-fingerprint-before.json`（18:35:20.512Z）与 `real-fingerprint-final.json`（18:44:51.046Z）。大小、SHA-256、mtime 对照 `allFingerprintsIdentical=true`。

| 真实文件 | 大小 | SHA-256 |
|---|---:|---|
| `shelldock.db` | 303104 | `43f8765cbc36f7d6fa04cd5aeb275853fd34cf9ee58cda93ee5b3608852102b5` |
| `shelldock.db-wal` | 535632 | `3dcb5b3fc1d5af8109edc3dd1d301622cddde5763a7b5422a395e01bc7432706` |
| `shelldock.db-shm` | 32768 | `457914db7681aecf07c2209ec3ab60f54d79437cee1595464e7c22e01f1c9d2f` |
| 真实备份旧 `…14-30-40-151Z-2760d2.sqlite` | 151552 | `c2560cc7a6087ed846790ae7fda2273a7d5d926093b24b58fe2817d20437ef38` |
| 真实备份新 `…18-27-50-913Z-773b0a.sqlite` | 303104 | `ede78ae1641267f219aaa8c51e9e7a8f07d45399afb096d5b3b74a132ceff279` |

真实 `backups/` 仅有上述两个常规文件；真实目录的 `restore.lock`、`recovery-required.json` 始终不存在。两次对照未观察到真实文件变化。

演练固定输入为工作区内副本：`snapshot/live-consistent.sqlite`（606208 字节，SHA-256 `29016368890b5c45f171bc5dc56fcc385ccdd0ccbcadc8f21532d5a8182c1824`）和 `input/backups/` 下两文件字节副本，详见 `evidence/input-manifest.json`。每个场景各自克隆，不写回输入；后续只使用这些本地副本。

## 2. 复现命令和证据入口

在 `D:\Projects\dsh-shelldock` 的 Bash 环境执行（均为隔离写入）：

```bash
node .tmp-tools/r12-restore-drill/drill.mjs \
  2>&1 | tee .tmp-tools/r12-restore-drill/evidence/drill-console.log
node .tmp-tools/r12-restore-drill/validate-evidence.mjs
node .tmp-tools/r12-restore-drill/fingerprint-real-readonly.mjs
```

- `drill.mjs` 最终退出 0，控制台结尾为 `DONE latest,old,rescue,rejections,corruptNewest,corruptBoth,lock,fault`。每项原始请求/响应摘要、前后状态、差异及清理结果在 `evidence/01-latest-success.json` 至 `08-commit-fault-direct.json`，汇总在 `drill-summary.json`。
- `validate-evidence.mjs` 独立只读核对上述 JSON，输出 `evidence/assertions.json`、`assertions-console.log`：`total:68, passed:68, failed:[], allPassed:true`，退出 0。校验器的早期失败是它自己把检查点后文件大小/缺省 `details` 假设错了，已修正，不是产品失败。
- `startHarness(dataDir)`（`harness-lib.mjs`）：只对隔离 `dataDir` 调生产 `openShellDockStore`；生产 `handleStorageApi` 绑定 `127.0.0.1:0` 临时端口。关闭后再开、跨进程检查、备份、恢复都走生产实现。未加载真实宿主凭据/认证。
- `reopen-check.mjs`：由独立新 Node 进程用生产 `openShellDockStore({dataDir})` 打开同一隔离副本并只读检查；环境只保留基本系统变量并指向隔离 `DSH_HOME`。

## 3. 只读源码理解：恢复到底做了什么

1. `src/host/api-storage.js:295-335`：只接受 `{backupId}` 或 `{latest:true}` 二选一。`backupId` 只在**当前 store 的备份目录登记** `listBackups()` 中查找；不传 `expectedSha256` 时自动采用该记录的 SHA。随后先 `store.close()`，再调用 `restoreLatestValidBackup`。
2. `src/host/storage.js:857-893`：获 `restore.lock`；将 `backups/` 中匹配 `^shelldock-.*\.sqlite$` 的物理文件按 mtime 新到旧扫描（不读 DB 登记），逐个 `verifyBackupFile`；通过期望 SHA 的**第一个**候选被选中。即使最新候选损坏，也会尝试更旧候选；这解释场景 5 的自动回退。
3. `src/host/storage.js:879-893`：候选复制为临时文件并再次整份校验；把当前主库及存在的 `-wal/-shm` **重命名**进 `quarantine/restore-previous-<UTC>-<rand>/`；把验证过的临时副本重命名为主库；清除恢复标记。`previousQuarantine` 表示有旧主库被保存；这不是新备份，也没有先调用 `store.backup()`。
4. `src/host/api-storage.js:337-398`：无论恢复成功或失败，都重新打开 store；把新实例自有属性逐项放回原 store 对象，调用 `onStoreReopened`，然后才在保存了恢复错误时抛出映射错误。成功返回 `restored{restoredFrom,sha256,schemaVersion,bytes,previousQuarantine,rolledBack,reopened}`、`usage`、`quota`、`backups`、`warnings`。`warnings` 只从 `restored.warnings` 透传；当前 storage 成功返回没有 `warnings/rejected/degraded`。
5. `src/host/api-storage.js:548-575,607-619`：HTTP 映射区分 400/404/409/422/500/423；本轮实际观测到 400 `RESTORE_TARGET_REQUIRED`、400 `INVALID_RESTORE_REQUEST`、404 `BACKUP_NOT_FOUND`、409 `BACKUP_HASH_MISMATCH`、409 `RESTORE_IN_PROGRESS`、422 `NO_VALID_BACKUP`。错误采用 `{ok:false,error:{code,message,details?}}`。
6. `src/host/storage.js:365-392`：`backup()` 先做一致性快照并整文件校验，再按整个文件的 `whole_sha256` 在**当前库的** `backup_records` 查重；只有整份字节完全相同才复用既有记录。否则插入新 id、分块记录和 `backup.save` 审计。查重不按逻辑业务数据判断。
7. `src/host/storage.js:536-553`：`verifyIntegrity({verifyBackupFiles:true})` 只遍历当前 DB 的 `backup_records` 并核对对应分块和磁盘文件，**不检查没有登记记录的物理文件**。这是下面“恢复旧备份后原新备份不可按 ID 找回，但整库校验 ok”的直接原因。

## 4. 真实用户可见状态基线（只读副本）

| 项目 | 当前 live | 原新备份 `002e55a1…` | 原旧备份 `4156c8a1…` |
|---|---|---|---|
| 本地主机 `…lenovo`，id `39af2f54…`，端口 22 | 存在，active，revision 6 | 同 live | **不存在** |
| tester 主机，id `8d558cad…`，端口 22422 | `deletedAt=2026-12-24T14:33:24.854Z`，revision 2，lastConnect `14:33:13.692Z` | 同 live | active，`deletedAt=null`，revision 1，lastConnect `14:29:28.953Z` |
| 布局 | `activeTool='files'`，revision 4，`leftWidth:280,rightWidth:560,monitorHeight:190,terminalHeight:380` | 同 live | `activeTool='commands'`，revision 3 |
| 设置快照 `settingsSnapshot.values` | 17 条原始设置行的有效快照对象（含 13 个键；以快照对快照比较为准） | 与 live 深度相等 | 与 live 深度相等 |
| `known_hosts` 行数 | 2 | 2 | 1 |
| `audit_log` / `backup_records` / `backup_parts` / `blobs` | 6 / 2 / 8 / 8 | 5 / 1 / 3 / 3 | 3 / 0 / 0 / 0 |
| 逻辑摘要（用户表 + 备份登记，去秘密字段后确定性摘要） | `37e007b8…` | `e35860da…` | `08a7ca2c…` |

live 比原新备份多出的 DB 内容是“登记原新备份自身及其分块/blob、对应备份审计”等簿记；用户可见的主机、设置、布局、known hosts 未变。**不能**把逻辑摘要不同直接解读为用户数据丢失。完整非秘密计数/差异见 `evidence/db-inspection.json`；演练从未导出真实密码、私钥或凭据原文。

## 5. 八项隔离演练结果

### 5.1 恢复最新备份成功、跨进程持久、再次备份

`POST /storage/verify {}` → 200，`ok:true`，`errors:[]`，`checked={blobs:8,archiveRevisions:0,archives:0,backups:2,backupFiles:2}`；分别带原旧、原新 `backupId` 校验也均 `ok:true`。

`POST /storage/restore {"backupId":"002e55a1-5abe-452c-8ec7-72e4afe02f39"}`（模拟 UI 只送 ID，不手写哈希）→ 200：

```json
{"ok":true,"restored":{"restoredFrom":"shelldock-backup-2026-12-24T18-27-50-913Z-773b0a.sqlite","sha256":"ede78ae1641267f219aaa8c51e9e7a8f07d45399afb096d5b3b74a132ceff279","schemaVersion":3,"bytes":303104,"previousQuarantine":true,"rolledBack":false,"reopened":true},"warnings":[]}
```

实际响应还包含 `usage/quota/backups`。旧 `store` 对象身份未换（`identityUnchanged:true`）、`closed:false`，`onStoreReopened` 调用 1 次。

| 可观察项 | 恢复前 live → 恢复原新备份后 |
|---|---|
| 逻辑摘要 | `37e007b8…` → `e35860da…`，与新备份逐表逻辑一致 |
| 本地主机 / tester | 均原样保留：本地 active；tester 仍为 deleted 状态/原时间；`hosts` 差异为空 |
| 设置快照、known_hosts、folders、archives | `settingsChangedKeys:[]`、`metaChangedKeys:[]`；其余相等 |
| 布局 | `activeTool:'files'`、revision 4，完全不变 |
| 备份登记 | 2 → 1；原新 `002e…` 自身登记从快照中消失，原旧 `4156c8a1…` 保留；`listBackups()` 只列原旧 |
| 备份相关簿记 | `audit_log 6→5`（去掉 seq6 的 `backup.save`），`backup_parts 8→3`，`blobs 8→3`；`sqlite_sequence` 随删行变化；这些不是用户设置变更 |
| 磁盘备份文件 | 恢复前后均只有原两个，字节未改；没有自动新增安全备份 |
| 隔离旧库 | 新增一个 `quarantine/restore-previous-…/shelldock.db`（606208 字节，SHA `ce9f2a46db…`）；是隔离保留的恢复前 live 主库，不在备份列表/登记 |

关闭该 harness 后顶层只剩隔离主库文件；再由全新 Node 进程打开同一目录：逻辑摘要仍 `e35860da…`，与重启前及新备份一致；完整性仍 `ok:true`；设置快照深度相等；布局仍 `files/rev4`；可见主机仍本地 lenovo + tester deleted；`listBackups()` 只有原旧且 `verified:true`。新 harness 重开同一副本摘要仍不变。**恢复后跨进程持久成立，不是仅内存假象。**

之后在同一恢复后副本做新备份：

- 第一次 `POST /storage/backup {}` → 201，`verified:true`，新 id `fa2cd290-db48-477a-b27d-6f8a332c1881`，303104 字节，SHA `a493530a28d2f9b6b9d015b342b4269b7d5cc91af0bcab9b5d56692fbac97e2b`（≠原新 SHA）；`verify {backupId:新id}` 通过，整体完整性 `ok:true`。用户数据/设置/布局/主机不变，只多 `backup.save` 审计及备份登记/分块/blob；用量 `backupRecords:2, backupFiles:3`（原二文件 + 新一份）。
- 第二次 `POST /storage/backup {}` → 201，又一新 id `0500cb5b-636a-4627-8e36-2c149f22d037`，606208 字节，SHA `be1f0a103a4831d2d330aa7829476e518c127a33676dccba93efb75f4897cd60`；完整性仍真，`backupRecords:3, backupFiles:4`。与第一次后相比仅审计/登记/分块/blob/`sqlite_sequence` 增，业务数据不变。
- 最终四文件哈希：原旧 `c2560cc7…`（151552）、原新 `ede78ae1…`（303104）、新一 `a493530a…`（303104）、新二 `be1f0a10…`（606208）。**原两份字节始终没被改写**；新增只在隔离目录。两次请求的 `deduplicated` 均未复用旧记录。

### 5.2 恢复旧备份：正常的历史回退语义

`POST /storage/restore {"backupId":"4156c8a1-4699-45f8-a30d-8f30c06daa61"}` → 200，`restoredFrom=…14-30-40-151Z-2760d2.sqlite`，SHA 原旧 `c2560cc7…`，151552 字节，schema 3，`previousQuarantine:true, rolledBack:false, reopened:true`，`warnings:[]`。逻辑摘要回到 `08a7ca2c…`；同一 store 仍打开且身份保持。

- 用户会看到：“本地”lenovo 主机整条消失（旧快照尚无它）；tester 从 deleted 变回 active，`deletedAt 2026-12-24T14:33:24.854Z → null`、revision `2→1`、lastConnect `14:33:13.692Z→14:29:28.953Z`、updatedAt `14:33:24.854Z→14:29:16.515Z`；`known_hosts 2→1`；布局 `files/rev4 → commands/rev3`；备份列表从“原旧”变空。设置快照不变（`settingsChangedKeys:[]`）。
- `audit_log 6→3`（移除后续 seq4/5/6），`backup_records 2→0`、`backup_parts 8→0`、`blobs 8→0`。`listBackups()==[]`；独立新进程重开仍为旧摘要、空登记且完整性真。
- 磁盘上仍是原旧+原新两个文件；没有新建自动备份。恢复后 `integrity` 为真只说明当前旧快照登记的 0 个备份及业务表一致，不表示它检查了盘上两个未登记文件（见 §3.7）。

### 5.3 误恢复旧备份后：先备份与立即救回的关键差异

**(a) 先备份，原最新会被新生成的旧态备份压在后面。** 在同一旧态副本 `POST /storage/backup {}` → 201，新登记 id `3020e6d3-c33f-4d4b-a4c3-0e807f25a40b`，151552 字节，SHA `b99be13b9d15011c4b9fa6d8729b14bdd1085d79bc8f31f3dd505be16ecf62ec`，验证通过；`backupRecords:1, backupFiles:3`（原旧、原新仍在盘 + 新生成）。旧态 DB 的登记只含这一个新备份，故 `POST /storage/restore {"backupId":"002e…"}` → **404 `BACKUP_NOT_FOUND`**，未重开未改数据。紧接着 `POST /storage/restore {"latest":true}` → 200，却恢复的是刚生成的 `…18-44-49-650Z-fc304b.sqlite`、SHA `b99be13b…`、151552 字节，而非 18:27 的原新 303104 字节备份；状态仍是旧态。

**(b) 不先备份，立即 latest 可以救回原最新。** 另一份克隆先恢复旧备份，随后直接 `POST /storage/restore {"latest":true}`（中间不备份）→ 200，`restoredFrom=…18-27-50-913Z-773b0a.sqlite`，SHA `ede78ae1…`，303104 字节；逻辑回到原新摘要，本地 lenovo 恢复、tester 的 deleted 标记恢复、布局回 `files/rev4`；旧数据仍只登记原旧。独立新进程重开摘要仍原新。磁盘未新增备份；隔离区保留两份旧库（原 live 606208 与中间旧态 303104）。

这是**存储 API 层可复现的救援路径**。当前恢复旧后 `listBackups()` 为空或只有后来新保存的记录，UI 是否有“恢复实际最新物理快照/撤销恢复”的入口需由产品层确认；不能据此声称 UI 有直接救回按钮。

### 5.4 非法/不匹配请求：全部安全拒绝

七种请求在同一个 live 副本依次发送。每项均：主逻辑摘要与 `shelldock.db` SHA 不变、两备份盘上字节不变、`onStoreReopened` 回调 0 次、`identityUnchanged:true, closed:false`、无锁/临时/隔离目录新增。

| 请求体 | HTTP / code |
|---|---|
| `{}` | 400 `RESTORE_TARGET_REQUIRED` |
| `{backupId:原旧, latest:true}` | 400 `INVALID_RESTORE_REQUEST` |
| `{backupId:"00000000-0000-0000-0000-000000000000"}` | 404 `BACKUP_NOT_FOUND` |
| `{backupId:原新, expectedSha256:原旧SHA}` | 409 `BACKUP_HASH_MISMATCH`，`details.rejected:[]`，`primaryUntouched:true,retryable:false`（在尝试恢复前就发现期望 SHA 不符） |
| `{backupId:原新, expectedSha256:"abc"}` | 400 `INVALID_RESTORE_REQUEST` |
| `{latest:"yes"}` | 400 `INVALID_RESTORE_REQUEST` |
| `{backupId:"   "}` | 400 `INVALID_RESTORE_REQUEST` |

### 5.5 最新候选损坏：按 ID 安全失败；latest 自动回退旧备份且无警告

只在隔离克隆将原新备份头部写成非 SQLite 文件（SHA 变 `e1a721…`，大小仍 303104），原旧备份字节正常。打开后 live 状态可读；`verify {}` → `ok:false`，唯一错误 `{scope:'backup-file',id:原新id,fileName:原新文件,reason:'file is not a database'}`；列表中原新 `verified:false`、原旧 `true`。

- `POST restore {backupId:原新id}` → **409 `BACKUP_HASH_MISMATCH`**，message“备份哈希与预期不一致或候选校验失败；主库未改动”，`details={expectedSha256:原新记录SHA, rejected:[{fileName:原新文件,reason:'file is not a database'}],primaryUntouched:true,retryable:false}`。逻辑摘要仍 live，主库重开成功且身份不变（hook 1 次）；磁盘备份仍旧正常/新损坏且字节未改，无锁/临时/新增隔离。实际原因是候选损坏，错误码却归为哈希不符，诊断不精确。
- 同一克隆再 `POST restore {latest:true}` → **200**，自动跳过坏候选，`restoredFrom=原旧文件`，SHA `c2560cc7…`，151552 字节，`previousQuarantine:true, rolledBack:false,reopened:true`，**`warnings:[]`，响应没有 `rejected/degraded/fallback` 字段**。逻辑从 live 降为旧摘要：本地主机消失、tester active、布局 commands。损坏的原新文件仍在盘且未修；`integrity` 于是反而 `ok:true`，因为当前旧快照的 `backup_records` 为空，孤儿坏文件不被遍历。

**判断：**“选择最新有效候选”是源码写明的设计（`src/host/storage.js:856-878`），不是恢复器把损坏文件误当成功；但调用者只看到成功且 `warnings:[]`，若 UI 仅提示“已恢复最新备份”而不突出实际恢复的是更旧的 `restoredFrom`，用户会误以为最新数据恢复成功。API 至少返回真实来源文件名/SHA/大小，故更准确说法是**缺少降级标记/显著提示**，而非完全没有来源信息。

### 5.6 两份候选都损坏：可解释的 422，主库不动

克隆中把原新和原旧都仅在隔离目录写坏。`verify {}` → `ok:false`，两条 `backup-file` 错误均为 `file is not a database`，两个列表项 `verified:false`。`POST restore {latest:true}` → **422 `NO_VALID_BACKUP`**，message“没有校验通过的兼容备份；主库未改动（2 份候选被拒绝）”，`details.rejected` 依扫描顺序列两候选及原因，`primaryUntouched:true`。hook 1 次重开原库、对象身份保持，live 摘要/主机/布局不变；备份字节与损坏后基线完全相同，无锁/临时/隔离。预存的备份损坏仍在，非恢复新造成。

### 5.7 真实恢复锁冲突：安全拒绝并保留外部锁

仅在隔离 `dataDir` 用 `wx` 新建**合成** `restore.lock`（`{pid:999999,at:…,token:'synthetic-r12-lock-fixture'}`），未碰真实锁。`POST restore {latest:true}` → **409 `RESTORE_IN_PROGRESS`**，message“已有恢复操作正在进行”，`details={retryable:true,primaryUntouched:true}`。API 会关闭并重开 store（hook 1 次），但主库摘要、备份字节不变，锁内容 SHA 不变，没有临时/隔离文件。`stop()` 后也不偷删外部锁；证据记录 `fixtureContentSurvived:true` 后脚本才清理自己的合成锁。

源码显示锁 mtime 超过 10 分钟后会尝试回收（`src/host/storage.js:861-864`）；**本轮没有做时钟/真实陈旧锁回收动态测试**，不能据此建议真实用户自行删锁。

### 5.8 提交故障回滚（生产 storage 内部故障注入）

不经过 harness，单独在隔离克隆调用生产 `restoreLatestValidBackup({dataDir, backupFileName:原旧文件, expectedSha256:原旧SHA, fault:'after-swap'})`。捕获 `RESTORE_FAILED`，message“已注入恢复提交故障；旧主库已回滚保持不变”，`rolledBack:true, rollbackFailed:[]`。最终主库 SHA 回到原始快照 `29016368…`，逻辑仍 live，`verifyBackupFile(main)` ok，顶层只剩主库，两备份字节未变，无锁/临时/隔离残留。

这验证的是 **storage 的 `after-swap` 注入分支**能恢复旧主库；不是实际磁盘满/权限失败，也不是 HTTP 生产层全面故障演练。

## 6. 正常语义、可复现缺口与最小修复建议

| 编号 | 分类 | 事实与证据 | 建议 |
|---|---|---|---|
| N1 | 正常快照语义 | 恢复是整库回退到备份时点，旧备份内自然没有后来新建的备份登记/审计/本地主机，布局也可回退；NEW 成功保留全部当前用户数据。见 §5.1–5.2。 | UI 在确认页明确“恢复到某时间点，会回到当时的设置、布局和主机记录”，不要宣传成只回滚某条数据。 |
| N2 | 行为边界/文档应明示 | 恢复前不自动生成普通备份登记，只将旧主库及其 sidecar 移入 `quarantine/restore-previous-*`；它不出现在列表/用量簿记登记中，会留盘。 | 若产品文案写“自动安全备份”，改为“恢复前自动隔离保留旧库”；确认页告知恢复本身不增加备份列表项。quarantine 当作敏感恢复现场保留/由产品规划清理，用户不要当普通备份管理。 |
| D1 | 可复现 API/UX 缺口（回退透明性） | NEW 坏时 latest 200 回退 OLD，真实 `restoredFrom/sha/bytes` 正确，但 `warnings:[]` 且无 `rejected/degraded`。 | 最小：storage 返回/API 响应增加 `requestedLatest:true, degraded:true, skipped:[{fileName,reason}]` 并写入 `warnings`（如 `RESTORE_FALLBACK_OLDER`）；UI 必须显眼显示实际恢复时间与降级警告/二次确认。更严格选项：latest 发现最新候选无效默认失败，除非显式 `allowFallback:true`。 |
| D2 | 可复现结构性风险（物理备份未登记；“latest 陷阱”） | 恢复旧态使原最新登记消失；按原新 ID 恢复 404，重备份后 latest 选中刚生成的旧态 `b99be13b…`。立即 latest 才救回原新。`verifyIntegrity` 只看当前登记，旧态下对孤儿坏文件报 ok。见 §5.3/5.5/§3.7。 | 最小产品保护：恢复前保留物理备份清单（至少 fileName/mtime/size/sha，不暴露绝对路径）；恢复后状态单独列“当前目录中有效但不在该快照登记里的快照”，允许用户显式选它或撤销回隔离前库；`integrity` 同时报告 `untrackedBackupFiles`，不要让整库 ok 被误读为全盘有效。紧急文案：误恢复旧态后不要先点“新建备份”。 |
| D3 | 可复现诊断分类问题（安全性未失效） | 坏的新备份按 ID 恢复返回 409 `BACKUP_HASH_MISMATCH`；`details.rejected[0].reason` 已正确写 `file is not a database`，message 也含“或候选校验失败”，但主码仍让 UI/用户以为哈希不符。原因是 `storage.js:872-878` 对所有候选被拒且带 expectedSha 一律抛该码。 | 将“结构性校验/schema 失败”与“校验通过但 SHA 不同”分开统计；前者无有效候选时用 `BACKUP_INVALID`/422 或至少细分错误码与文案。UI 展示候选拒绝原因和“主库未改，可选另一份已验证备份”。 |
| D4 | 可观察但属快照/整文件查重语义（文档/容量注意） | 连续两次新备份各得新 id；大小 303104→606208，磁盘文件 3→4、登记 1→3。`backup()` 按整份 `whole_sha256` 匹配，而每次备份登记/审计写回会改变后续快照字节，所以业务数据没变也不命中 dedup。 | 不要承诺跨次逻辑去重；文档注明通常每次成功备份会新增一份，显示实际文件占用。若产品确需逻辑去重应另设计并验证配额/保留策略；本轮未测 quota/prune，勿把未触发去重直接定性为数据安全缺陷。 |

以上是建议，**没有修改 `src/**`**。优先级建议：D1/D2（防用户以为已恢复最新/错过原最新）高于 D3 文案，D4 至少文档说明。

## 7. 真实产品后续如何恢复与注意事项

以下是对用户/产品操作的说明，不是本次已替用户执行的操作。

1. **确认目标**：原新备份的时间为 2026-12-24 18:27:50.913 UTC（文件名时间 18-27-50-913Z；若本机 UTC+8 为 12-25 02:27:50），大小 303104、schema 3。原旧备份文件时间 14:30:40 UTC、151552 字节。UI 显示时区可能不同，请以实际文件时间/大小和恢复返回的 SHA 核对；恢复“原新”预期保留本地 lenovo 和 tester 的 deleted 状态、布局 `files/rev4`。恢复“原旧”会失去本地主机并回退到 commands/旧备份列表，这是快照语义。
2. **先保护当前状态**：在真实 UI 先做一次正常“新建备份”并等它验证成功/记录其时间（新增备份会成为最新，故不要随后把通用 latest 误当原新）。也可由操作者在产品支持范围内另存当前数据目录的只读归档作为额外保险；不要直接手改真实 SQLite/凭据。备份操作会新增隔离确认点，但不改变用户设置/主机数据。
3. **明确选择恢复点**：在真实产品恢复入口优先按具体备份条目/时间选择原新，避免在候选损坏或目录已回退时盲用 latest。确认提示中要理解“会回到快照时点”，等待应用完成存储重开，期间不要并发备份/导出/改设置。本轮只在隔离 API 证明在线开关重开；真实桌面按钮、排序和是否提供 latest 入口由 UI 负责人核实。
4. **恢复后验证**：检查主机列表有本地 lenovo（active）和 tester（deleted 状态保留）、布局 activeTool files、设置无明显变化；备份列表可能只剩原旧（预期），不代表恢复失败。再做一次正常备份并确认它 `verified`/成功，然后由独立重开后的界面确认持久（隔离已用独立进程验证）。恢复前的旧 live 被放在隔离区，不是新备份，不要把它误认为备份列表丢失。
5. **误恢复旧备份时**：若还没新建备份且原新物理文件仍在盘，隔离 API 实验表明立即 `restore {latest:true}` 可选回原新（18:27 比旧 14:30 新）；但真实 UI 是否提供该入口未验证，若界面仅显示空列表不要把它理解为盘上没有恢复点。**不要先点新建备份**，否则刚保存的旧态成为最新。保留现场并让产品操作者按物理有效快照恢复或使用恢复前隔离旧库，不要删除/覆盖原备份。
6. **失败响应处理**：400 为请求错误，纠正请求即可且本轮观测无任何变更；404 为当前目录无此 ID（尤其旧态下原新 ID），不要尝试手改 DB 登记；409 `BACKUP_HASH_MISMATCH` 时主库未改，检查实际损坏/候选，勿盲目重试；409 `RESTORE_IN_PROGRESS` 等待并确认无恢复操作，**不要直接删除真实锁**，过期锁回收本轮未动态验证；422 `NO_VALID_BACKUP` 表示没有通过校验的候选且主库未改，保留全部备份现场、不要用损坏文件覆盖主库；500 表示写入/提交/重开层故障，按错误 details 和现场处理，不能仅凭本轮注入回滚测试保证所有真实灾难可自动恢复。
7. **敏感性与保留**：隔离区和真实 `quarantine/` 是完整旧 DB 副本，可能含凭据元数据等敏感信息；本报告未输出秘密原文。不要公开备份文件/隔离文件；是否清理请由操作者确认不再需要恢复后按产品安全流程处理。

## 8. 未覆盖/限制

- 没有真实桌面 UI 点击回放、真实恢复、真实 SSH 命令测试；真实本地主机保持现网状态。
- 没有用真实凭据/私钥，也未绕过任何认证；只验证存储层，不证明 UI 必会正确显示 D1/D2 或正确禁用并发操作。
- 未实测真实磁盘满、文件权限拒绝、杀进程断电、`RESTORE_WRITE_FAILED/RESTORE_COPY_INVALID` 的实际 I/O 触发、重开失败后的 500/不可用状态或并发请求。相关源码分支只能说明预期错误映射；不能宣称穷尽故障矩阵。
- 未动态验证超过 10 分钟锁回收、quota 达限后的 prune/保留策略、备份损坏修复、长周期隔离目录清理；仅测上述两份实际备份的隔离副本及注入损坏/故障。
- 单机 Windows/Node 26.13.1 证据包；所有真实性结论以本报告时间点只读指纹为限。
