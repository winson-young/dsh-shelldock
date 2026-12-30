# Stage 08 · 服务器与连接管理｜当前交付状态

[第八站路线图](roadmap.md#stage-08--服务器与连接管理) · [原始验收清单](requirements/acceptance.md) · [分批验证记录](implementation.md#quick-connect)

**已分批交付，未整站签收。** 原始范围是 **12 项 / 37 条 AC**：连接管理 6 项 18 条、认证 3 项 9 条、导入 3 项 10 条。下表按需求对照实现，不代表逐条通过。08.1 是新增入口，08.6 的第三方手动导入是提前交付，两者均不增加原始计数。

## 交付与复核

批次链接指向 2026-12-30 当批验证记录；证据列链接到专项测试。隔离浏览器、临时数据库、内存凭据和本机回环的结果不能代替已安装 DSH Desktop 上的验收。

| 批次 | 第八站原始需求 | 当前交付 | 已有证据 | 尚待复核或交付 |
| --- | --- | --- | --- | --- |
| [08.1 临时直连](implementation.md#quick-connect) | 新增，无独立原始 ID | 命令面板用 `user@host[:port]` 或 `user@[IPv6][:port]` 临时密码登录，不保存主机或凭据。 | [一次性信任与回环](../test/stage08-connections.test.js)：确认指纹前不发送认证信息；退出后原标签可重连。 | 桌面复核拒绝、重试及重连重新询问密码；不套用同址已存主机配置。 |
| [08.2 目录与生产提示](implementation.md#host-directory) | [CON-02](requirements/acceptance.md#con-02) | 多词搜索与本机收藏、环境、标签组合筛选；生产目标显示文字，高风险文件操作额外确认。 | [跨字段匹配](../test/stage08-marks.test.js)、[生产核对](../test/stage08-production.test.js)；回环验证删除按钮及取消后重置，未执行删除。 | 在连接页复核长备注与 IPv6 悬停、会话圆点、方向键、Enter、Esc 及中文输入法；命令面板测试不能替代连接页。 |
| [08.3 批量管理](implementation.md#catalog-batch) | [CON-08](requirements/acceptance.md#con-08)、[CON-10](requirements/acceptance.md#con-10) | 跨筛选多选，最多 3 台并发、逐台交互认证；批量标记、拖放调序与事务移动。 | [阈值与选择](../test/stage08-batch.test.js)：11 台取消零启动，10 台不触发数量确认；[队列](../test/stage08-queue.test.js)与[移动回滚](../test/stage08-move.test.js)。 | 桌面复核隐藏或生产目标的独立确认、混合成功与失败、树外松手后原树不变。 |
| [08.4 复制与回收站](implementation.md#host-lifecycle) | [CON-12](requirements/acceptance.md#con-12)、[CON-13](requirements/acceptance.md#con-13)、[CON-14](requirements/acceptance.md#con-14) | 递归提示跳板依赖，支持恢复改名、逐项彻底删除；按修订策略独立复制跳板链，默认只复制配置，凭据需显式选择。 | [复制与补偿](../test/stage08-clone.test.js)、[恢复与彻底删除](../test/stage08-recycle.test.js)；回环验证恢复和副本登录，多跳转发使用替身。 | 用真实凭据服务和受控多跳链路复核副本独立登录、删除后凭据不可用及引用者报错。 |
| [08.5 认证与主机设置](implementation.md#host-access) | [AUTH-06](requirements/acceptance.md#auth-06)、[AUTH-07](requirements/acceptance.md#auth-07)、[AUTH-08](requirements/acceptance.md#auth-08) | 本机 SSH Agent 不转发；登录命令默认关闭，启用后每会话仅首屏发送一次；终端覆盖可恢复全局，重连生效。 | [Agent 握手](../test/stage085-agent.test.js)、[命令去重](../test/stage085-login.test.js)、[覆盖重置](../test/stage085-access.test.js)；Windows 测试管道回环验证分屏与重连。 | 真实系统 Agent、macOS / Linux 套接字及不同主机编码与键位隔离仍需实测。 |
| [08.6 配置导入](implementation.md#connection-import) | [IMP-01](requirements/acceptance.md#imp-01)、[IMP-06](requirements/acceptance.md#imp-06)、[IMP-07](requirements/acceptance.md#imp-07)（仅文本表格） | OpenSSH、CSV / TSV / TXT，保留 JSON 清单；按规范地址、端口和用户名去重，预览勾选并按来源报告。表格密码默认丢弃，显式选择才写凭据服务。 | [导入与回滚](../test/stage086-import.test.js)、[OpenSSH](../test/stage086-openssh.test.js)、[文本表格](../test/stage086-table.test.js)；撤选末跳后无残留引用。 | **XLSX 暂缓**，不能按完整 IMP-07 签收；用真实凭据服务复核失败补偿及报告、日志脱敏。 |

## 提前交付，不计入第八站原始范围

[Stage 14](roadmap.md#stage-14--数据迁移备份与同步) 的 [IMP-02](requirements/acceptance.md#imp-02)（参考客户端，对应 FinalShell）与 [IMP-03](requirements/acceptance.md#imp-03)（Xshell）已在 08.6 提供手选文件或目录导入。仅迁移 SSH 配置，不解密第三方密码、不迁移私钥；[客户端解析测试](../test/stage086-clients.test.js)使用合成样本。真实版本兼容性与目录自动发现仍待后续验证或实现；SecureCRT、MobaXterm 未在本批交付。
