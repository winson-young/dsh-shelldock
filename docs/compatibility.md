# DSH 版本兼容性

适用于 **ShellDock 1.1.1 / 1.1.2 / 1.1.3 / 1.2.0 / 1.2.1** · 核查日期：2026-12-31。

**最低已核查版本是 DSH `0.2.3-alpha.1`。** 1.1.2 延续 1.1.1 的下列 16 个已发布版本支持名单，推荐使用本次核查时官方 `latest` / `next` 的 `0.4.0-rc.2`。这里说的是 DSH 运行时；Desktop 安装包的 `0.2.1` 等版本号不能拿来直接比较。

| DSH 系列 | 支持的完整版本 |
| :--- | :--- |
| 0.2.3 | `0.2.3-alpha.1`、`0.2.3-alpha.2`、`0.2.3-alpha.3`、`0.2.3-alpha.4` |
| 0.3.0 | `0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5` |
| 0.4.0 | `0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1`、`0.4.0-rc.2` |
| 0.4.1 | `0.4.1-alpha.1` |

版本声明使用精确名单。`alpha` 和 `rc` 都是预发布版本；没有把尚未发布的 `0.3.0`、`0.4.0` 稳定版当成已经验证，也不自动放行后续版本。新 DSH 发布后，需要补核契约并更新名单。

## 1.1.1 修正了什么

1.1.0 使用 `^0.3.0-rc.4 || ^0.4.0-rc.1`。这既漏掉了部分接口兼容的已发布版本，也会通过 DSH 的预发布匹配规则自动接受一些未核查版本。官方检查器使用 `semver.satisfies(version, range, { includePrerelease: true })`；`engines.dsh` 存在时优先采用它。

本次查证没有发现 `0.3.0-rc.4` 对应的 API 引入断点。真正的最低边界在 `0.2.3-alpha.1`：从这一版起，WebServer 提供插件所需的 `auth: "required"` 前缀路由及 Node HTTP 响应流契约。对 19 个已发布的 0.2.0～0.2.2 版本逐一核查，均缺少这个路由契约，因此不声明支持。更早的 0.0 / 0.1 系列未进行完整核查，也不在支持名单内。

1.1.1 只修正清单、版本边界测试和文档，不改变插件业务代码或存档格式。

1.1.2 修复终端选区与右键复制，保持宿主代码、存档格式和支持名单不变；更新后的完整客户端已在这 16 版官方组件上复测加载、插槽、布局与卸载契约。下文完整矩阵和发行物指纹仍属于 1.1.1，不改写为新构建证据。详见[1.1.2 交互修复与验证](implementation.md#terminal-selection)。

1.1.3 仅更新许可证、贡献与安全文档、CI 与发布配置及版本元数据，不改变插件代码、存档格式或支持名单；兼容性结论沿用 1.1.2。

1.2.0 将 SSH/SFTP 运行时依赖 `ssh2` 从 1.17.0 升级到 2.0.0，并使用 `esbuild` 0.28.2 重新构建客户端。DSH 支持名单及存档格式不变；下方历史验证矩阵不代表 1.2.0 已在全部宿主版本上重新实测。

1.2.1 修复 Windows Server 2025 上受管工作区与外部编辑器可能因残留的 SYSTEM 和 Administrators 授权而无法初始化的问题。清理后仍要求仅当前宿主用户可访问。DSH 支持名单和存档格式不变。

## 如何查证

来源为[官方 DSH npm 发布元数据](https://registry.npmjs.org/@deepseek-ai%2Fdsh)及相同版本的官方组件包。核对 WebServer、凭据服务、模块加载器、插槽与布局服务的实现和类型；使用的 127 项源码证据对应下载包，均核验 npm 的 SHA-512 完整性摘要。

最低候选的关键公开源码：

- [WebServer 0.2.3-alpha.1](https://unpkg.com/@deepseek-ai/dsh-host-webserver@0.2.3-alpha.1/src/index.ts)：认证前缀、Node HTTP handler、SSE 响应生命周期和路由注销。
- [SlotRegistry 0.2.3-alpha.1](https://unpkg.com/@deepseek-ai/dsh-client-ui-renderer@0.2.3-alpha.1/src/client/registry.ts)：普通回调和生成器形式的 `slots.inject`，通过 `ctx.effect` 回收。
- [Layout 0.2.3-alpha.1](https://unpkg.com/@deepseek-ai/dsh-client-ui-layout@0.2.3-alpha.1/src/client/service.ts)：`selectPanel` 和 `panelInfo`。
- [官方兼容性检查器](https://unpkg.com/@deepseek-ai/dsh-app-boot@0.4.0-rc.2/src/plugin-compatibility.ts)：版本判断及预发布规则。

可审查的[完整版本矩阵与来源摘要](evidence/dsh-compatibility-1.1.1.json)包含版本、依赖、源码 SHA-256、官方 tarball URL、npm 完整性核验及隔离测试结果；不包含本机凭据、用户存档或测试端口。

## 实际执行的检查

1.1.1 的 16 个版本均进行了下列隔离契约检查。不是只用本项目的模拟 Host 判断兼容；1.1.2 的客户端复测范围见上文。

| 检查面 | 实际实现与检查内容 |
| :--- | :--- |
| Host | 官方发布的 WebServer、匹配依赖范围的真实 Cordis，以及当前 ShellDock 入口。无授权提供者返回 503；授权拒绝返回 401；授权后 health / bootstrap 成功；缺少凭据服务正常降级 |
| 响应流与清理 | 收到 SSE 初始帧及目录事件；卸载结束 SSE、注销路由，关闭测试端口，释放隔离 SQLite 数据目录 |
| Client | 官方 ClientModuleSystem 加载当前完整客户端构建；真实 SlotRegistry / SlotCore 及 LayoutController 验证侧栏、主面板、面板恢复、选择订阅与卸载清理 |

| DSH 版本组 | 实际 Cordis | 实际 Schemastery | 客户端 React |
| :--- | :--- | :--- | :--- |
| 0.2.3-alpha.1 | 4.1.0 | 3.19.0 | 18.2.0 |
| 0.2.3-alpha.2～4；0.3.0-alpha.1、rc.1～5 | 4.2.1 | 3.20.1 | 19.3.1 |
| 0.4.0-alpha.1～3 | 4.2.2-alpha.4 | 3.20.2-alpha.4 | 19.3.1 |
| 0.4.0-rc.1～2 | 4.3.0 | 3.21.0 | 19.3.1 |
| 0.4.1-alpha.1 | 4.3.1-alpha.1 | 3.21.1-alpha.1 | 19.3.1 |

检查环境为 Windows、Node.js 24.22.3。旧版依赖放在独立测试目录，不更改正在运行的 DSH 配置、已安装插件或用户凭据。

## 验证边界与运行要求

- **这是组件 API 与插件生命周期兼容性检查，不是逐版完整 Desktop 验收。** Host 授权提供者、Peer、客户端根插槽和布局状态源是隔离夹具；未逐版验证完整登录流程、页面渲染、打包后的 Desktop、远端 SSH/SFTP 和各操作系统行为。
- 凭据服务的读、改、删接口进行了源码核对；本轮没有写入真实凭据库。没有凭据服务时，不能记住密码或私钥口令。
- ShellDock 使用 `node:sqlite`。官方 DSH `0.2.3-alpha.1` 的 Node 要求为 `>=24.9.0`；表中其余版本为 `^24.22.3 || >=26.13.1`。安装 npm / 源码版 DSH 时应遵守相应运行时要求；本轮没有在 Node 26 上验收。
- DSH Desktop `0.2.1` 安装目录在本次环境中实际承载 DSH `0.4.0-rc.2`。应让 DSH 助手读取当前运行时版本，不要根据文件夹名字推断。

仓库内可执行 `node --test test/dsh-compatibility.test.js`，复核清单、锁文件、名单、证据覆盖和拒绝边界。该离线回归不下载 DSH，也不重新执行上述官方组件测试。

[返回安装说明](../README.md#从源码安装) · [实现与实测](implementation.md#dsh-版本兼容性)
