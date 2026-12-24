# ShellDock · 远港

为 DeepSeek Harness（DSH）打造的现代化原生 SSH 工作台插件。

> **当前状态：Stage 01 · 开港基石，开发预览。** 需求基线仍为 v0.2；仓库已有可运行的本地工作台壳层、选项中心、SQLite 存档/备份和隔离浏览器回归。**已通过 DSH 的插件管理器以本地目录链接方式安装并启用到本机 `desktop` profile（运行版本 `0.3.0-rc.5`）；尚未连接真实 SSH。** 管理器报告 `application: applied`，运行中的宿主已打开插件 SQLite；真实 GUI 的最终视觉、交互与跨重启验收仍待补证。下方 139 项功能清单与 421 条验收标准仍是目标约定，不代表已经交付。
>
> 本阶段真正落地的内容、测试证据和未完成项见 [Stage 01 实现与验收状态](docs/stage01-status.md)。

## Stage 01 已落地（开发预览）

| 范围 | 本仓库现状 |
| --- | --- |
| 插件包 | [package.json](package.json)、[cordis.patch.yml](cordis.patch.yml)、[icon.svg](icon.svg)、中英 locale；开发依赖只用于浏览器回归，不随 `npm pack` 发布。 |
| 宿主入口 | [index.js](index.js) 注入 `webServer`，用生命周期持有 SQLite 实例并注册带 `auth: 'required'` 的 `/shelldock/api`；卸载先注销路由再关闭库。 |
| 客户端 | [client.js](client.js) 注册侧栏入口和独立主面板；四区六工具页空壳、三根可拖/键盘/双击的布局分隔条、选项中心 6 组 17 项。仅减少动效、区域边界及尺寸/选择持久化等壳层行为已接线；空白占位不是 SSH 会话。 |
| 统一存档 | [src/host/storage.js](src/host/storage.js) 使用目标运行时的 `node:sqlite`，实现设置/布局 CAS、分块内容归档、去重校验、同步旧修订清理、`VACUUM INTO` 备份、损坏隔离、迁移失败恢复和显式备份恢复。 |
| 接口 | [src/host/api.js](src/host/api.js) 提供 health/bootstrap/settings/layout/archive/archive prune；严格 JSON/大小检查、无缓存、错误码与失败回滚提示。 |

**不是可宣称“Stage 01 完成”的版本。** 真实 SSH 连接、终端输入输出、传输、隧道、进程和监控数据、会话标签状态、关闭确认与退出编排均尚未接入。SQLite 可用的是 schema 0→1 新库与本地备份 PoC，不是旧 JSON/文本存量升级或强制杀进程/掉电验收。右上/左侧占位、无活动会话的确认策略纯函数不等于业务验收。

### 运行验证

```bash
npm install
npm run check
npm test                 # 19 项：设置、SQLite、HTTP API、宿主生命周期与清单
npm run test:browser     # 真实 Chrome/Chromium，经隔离宿主契约夹具；非真实 DSH GUI 验收
```

浏览器回归使用临时数据目录和模拟的 slots/layout 公开契约，验证实际 React 渲染、侧栏入口、六工具页、17 个设置控件、SQLite 往返、键盘/双击/最小值几何与响应式换列。它不会加载 profile 或修改当前 DSH GUI。浏览器不在默认位置时设置 `SHELLDOCK_BROWSER_PATH`；缺少浏览器时该可选命令会明确报错，而 `npm test` 不依赖 Chrome。

## 需求基线

ShellDock 以固定的外部公开功能文档为体验蓝本，面向 DSH 原生插件形态独立设计，并纳入用户要求的“本地编辑器保存后自动安全回传远端”能力。

| 文档 | 内容 |
| --- | --- |
| [需求说明与范围](docs/requirements/README.md) | 文档定位、快照来源、优先级、架构约束、风险与放行门禁。 |
| [功能清单](docs/requirements/feature-inventory.md) | **16 个模块、139 项功能**，按 M1 / M2 / M3 / DSH 标出范围与边界。 |
| [交互规范](docs/requirements/interactions.md) | 每项功能的操作、反馈、状态转换与失败处理；含 ShellDock 差异化 LINK 设计。 |
| [验收标准](docs/requirements/acceptance.md) | **421 条可独立验证的检查**，便于实施后逐项勾选并留存证据；目前全部未通过。 |
| [结构化需求目录](docs/requirements/catalog.json) | `v0.2` 基线机读源：稳定编号、优先级、来源、交互与验收条件。 |
| [开发旅程 · 动效预演](docs/shelldock-journey.html) | 离线单文件：把 139 项需求串成三幕、15 个开发小阶段，逐幕看完成态与所解决的问题；均为目标预演，非实机截图。 |

v0.2 定稿的存储基线：ShellDock 自己的结构化存档（含命令输入历史、草稿与恢复）、同步基线与私有内容存档/备份统一进应用私有 SQLite 主库 `shelldock.db`；原始凭据留在系统安全存储，SSH `known_hosts` 信任记录仍由 OpenSSH/宿主维护，受管工作副本、远端真实文件、导入源与第三方 `ip2region.xdb` 保持普通文件；远端同步仍是整体 AES-256-GCM 加密的单文件 `shelldock-sync.db.enc`。SQLite 打包、WAL 并发/崩溃恢复和旧存档迁移（含 JSON 与旧草稿/本地历史文本）已列为 M1 放行 PoC，尚未验证。

## 基线摘要

- **M1（首个可用闭环 MVP）：** 43 项；**M2（首个完整 V1）：** 68 项；**M3（后续增强）：** 27 项；**DSH（宿主生命周期）：** 1 项。
- **来源坐标：** 外部功能蓝本提交 `30f3ebf6bfa0360f00aa3d30e922036182a941c5`；蓝本文件 SHA-256 `f465d76530c5d8a9eac103ab4a4cfb0b7b39ee066e6bd3e300c8e1398313816e`。
- **差异化：** LINK-01…08 的本地编辑器自动回传是 `X` 产品要求，不是功能蓝本基线，须先完成宿主/文件系统 PoC 再承诺交付；宿主布局、进程与安装生命周期项同样以 DSH 实际公开能力为准。
- **独立实现：** 不复制参考产品源码或美术资产；参考产品为 source-available 许可而非可直接取用代码的宽松开源许可，详见范围文档。
