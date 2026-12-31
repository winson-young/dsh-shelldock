<h1 align="center">
  <img src="docs/images/harbor.png" width="100%" alt="ShellDock 远港 · DeepSeek Harness 的 SSH 工作台">
</h1>

<p align="center"><strong>远港 · DeepSeek Harness 的 SSH 插件</strong><br>开分屏、传目录，用本机编辑器改远端文件。</p>

<p align="center">
  <a href="https://github.com/winson-young/dsh-shelldock/actions/workflows/ci.yml"><img src="https://github.com/winson-young/dsh-shelldock/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/dsh-shelldock"><img src="https://img.shields.io/npm/v/dsh-shelldock" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
</p>

<p align="center"><a href="#从源码安装"><strong>安装</strong></a> &nbsp;·&nbsp; <a href="#连接服务器">首次连接</a> &nbsp;·&nbsp; <a href="#导入已有连接">导入主机</a> &nbsp;·&nbsp; <a href="docs/guide.md">使用手册</a></p>

<p align="center"><picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/workspace.png">
  <img src="docs/images/terminal-to-files.gif" width="100%" alt="完整工作台：进入 public，右侧跟随切换目录。把 index.html 拖进命令栏，按回车查看网页前六行。">
</picture></p>

<p align="center"><strong>终端切换目录，文件面板跟着走。</strong><br>拖回文件只填路径，按回车才执行。<br><a href="docs/images/workspace.png">查看原尺寸</a> &nbsp;·&nbsp; <a href="#终端与文件联动">跟随条件</a></p>

---

<p align="center"><a href="#连接服务器">连接</a> &nbsp;·&nbsp; <a href="#服务器管理">主机</a> &nbsp;·&nbsp; <a href="#终端速查">分屏</a> &nbsp;·&nbsp; <a href="#快捷命令与共享草稿">命令</a> &nbsp;·&nbsp; <a href="#搜索和整理远端文件">文件</a></p>

<p align="center"><a href="#传输文件">传输</a> &nbsp;·&nbsp; <a href="#外部编辑">编辑</a> &nbsp;·&nbsp; <a href="#排查进程和网络">监控</a> &nbsp;·&nbsp; <a href="#个性化">外观</a> &nbsp;·&nbsp; <a href="#数据与备份">备份</a></p>

<a id="连接服务器"></a>

## <img src="docs/images/connect.svg" width="32" height="32" align="absmiddle" alt=""> 连一台服务器

从 DeepSeek Harness（DSH）侧栏打开 **远港 ShellDock**。第一次用？先看[安装步骤](#从源码安装)。

**只用这一次**，按 <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>K</kbd>，输入 `用户名@主机:端口`，选 **临时直连**。省略端口就是 `22`，密码在下一步单独填。

<p align="center"><img src="docs/images/quick-connect.png" width="580" alt="在命令面板输入 ops@192.0.2.10:2222，选择临时直连。"></p>

**以后还要用**，点 **新建连接**，填名称、地址、端口和用户名，选密码、私钥文件或 SSH Agent。保存后双击主机。连上后输入 `whoami` 和 `pwd`，看看自己以谁的身份登录、落在哪个目录。

> 首次连接前，通过可信渠道向管理员核对主机指纹。不一致就取消。临时直连只用本次密码，不保存主机、密码或本机命令历史，也不开启跳板、监控和受管外部编辑。

<details>
<summary><strong>内网服务器、代理和登录后自动进入项目</strong></summary>

保存连接时可指定跳板主机，逐跳核对指纹，或选择免认证的 HTTP CONNECT / SOCKS5 代理。SSH Agent 使用运行 DSH 的电脑上已加载的密钥，不转发给服务器。

给单台主机指定编码、TERM、退格键、Delete 和保活间隔。还可以将 `cd /srv/harbor` 存成快捷命令，选为登录命令。每次连接或重连只在首个 Shell 就绪时发一次，拆分不会重发。[配置认证与登录 →](docs/guide.md#认证与登录)

</details>

<a id="服务器管理"></a>

## <img src="docs/images/fleet.svg" width="32" height="32" align="absmiddle" alt=""> 管好一整批主机

**找机器**：按项目建文件夹，用收藏和最近连接找回常用主机。也可以把「测试环境」「华东」「Web」叠在一起筛选。命令面板还能直接搜索已打开的会话。

**批量操作**：勾选多台，一起连接、移动或改标签。复制连接默认不带密码和私钥口令。误删的连接可从回收站恢复。

**分清生产和测试**：把主机标成生产环境，窗口标题和标签页会提醒你。批量发命令、执行高风险文件操作时，还要再核对生产目标。

<a id="导入已有连接"></a>

### 从其他客户端迁入

打开 **连接管理器 → 导入连接…**，先看预览，再勾选要保留的主机。

| 来源 | 选择这些文件 |
| :--- | :--- |
| **Xshell** | `Sessions` 目录、`.xsh` 或未加密的 ZIP 型 `.xts` |
| **FinalShell** | `conn` 目录或 `*_connect_config.json` |
| **OpenSSH** | `config`，或包含引用文件的配置目录 |
| **表格和 JSON** | CSV、TSV、TXT 或连接数组。Excel 先另存为 CSV |

不解密第三方密码，不覆盖重复连接。私钥请在导入后重新指定。

[导入说明](docs/guide.md#导入连接) · [批量管理](docs/guide.md#批量管理服务器) · [恢复与彻底删除](docs/guide.md#回收站)

<a id="终端速查"></a>

## <img src="docs/images/panes.svg" width="32" height="32" align="absmiddle" alt=""> 一台主机，多屏并排

点终端右上角的拆分按钮，上面看网页源码，下面跟着日志跑。切去另一台服务器，再回来，光标仍在上次用的分屏里。

[![浅色工作台：左边是收藏和会话，中间两个分屏分别停在 public 和 logs，右边是快捷命令卡片](docs/images/split-commands.png)](docs/images/split-commands.png)

标签可以改名、排序、复制会话和批量关闭。分屏可以上下或左右拆开、拖动重排、平分或单独放大。每个分屏有自己的目录、回滚、查找、缩放和命令草稿。

**断线后仍能复制末屏。** 重连会保留布局和主屏回滚，为各分屏打开新的 Shell，不会恢复之前运行的进程。

| 想做什么 | 默认操作 |
| :--- | :--- |
| 复制输出 | 拖选后点 **复制**，或 `Ctrl+Shift+C` / 右键菜单复制。有选区时右键不会直接粘贴；`Ctrl+C` 留给中断 |
| 粘贴前先看一眼 | `F6` 切到命令栏，再 `Ctrl+Shift+V`。直接粘到 Shell 可能立即执行 |
| 查找之前的输出 | `Ctrl+Shift+F`，`Enter` 找更早的匹配，`Esc` 返回 |
| 专心看终端 | `Ctrl+Shift+Enter` 切换全屏；`Ctrl` 配合 `+`、`-`、`0` 调整当前分屏字号 |

选区会固定当前画面，后台继续接收输出；复制后点 **继续显示** 或按 `Esc`。Vim 或 tmux 接管鼠标时，按住 `Shift` 拖选。想松手就复制？打开 **选项中心 → 终端 → 选中即复制**。[更多键鼠操作 →](docs/guide.md#复制和粘贴)

<a id="快捷命令与共享草稿"></a>

## <img src="docs/images/commands.svg" width="32" height="32" align="absmiddle" alt=""> 把常用命令做成卡片

每次发版都要确认网页标题？在 **命令 → 新建命令** 里勾选 **启用参数模板**，保存这一行：

```sh
grep -n -- {{关键词}} {{文件}}
```

填入 `title` 和文件路径，远港会把两个参数分别加上引号。即便路径有空格，也能先看清**将要发送的原文**：

```sh
grep -n -- 'title' '/srv/harbor/public/index.html'
```

- **临时写一句**：按 `F6` 进命令栏，`Tab` 补全命令或路径，`↑` 找这台主机的历史命令。选历史或点卡片的 **仅填入** 都不会发送。
- **找回上次那句**：按前缀或关键词搜索，常用的可以收藏。本机历史不采集 Shell 原始按键。想读远端 Bash 或 Zsh 历史，需要主动开启。
- **留给下次用**：把命令分组、收藏、搜索、拖动排序。选中终端内容也能转存到共享草稿，跨会话整理多行，再把其中几行存成卡片。
- **发给多台**：默认只发到当前分屏。点 **发送到 → 勾选…** 选几台，或选择全部就绪会话。首次批量发送先看清单，每个会话只收一份，生产目标每次都要确认。

送达不等于执行成功。重试前先看各台终端的输出。[历史与隐私](docs/guide.md#分屏命令栏与历史) · [参数、草稿和批量发送](docs/guide.md#快捷命令与共享草稿)

<a id="搜索和整理远端文件"></a>

## <img src="docs/images/browse.svg" width="32" height="32" align="absmiddle" alt=""> 终端与文件双向联动

<a id="终端与文件联动"></a>

**终端 → 文件**　文件面板默认跟随当前分屏报告的目录。输出里出现一条路径？选中它，右键 **在文件中定位**。即使它藏在好几层子目录里，也不用逐层展开。

**文件 → 终端**　右键文件夹选 **在终端进入目录…**，命令栏会准备好 `cd`。也可以把选中的多个文件拖到当前终端或命令栏，路径会自动加引号，不会自动发送。

目录跟随优先使用 Shell 上报的 OSC 7。没有上报时，可在符合条件的 Linux 主机上只读探测；无法识别就手动导航。[跟随条件与常用位置 →](docs/guide.md#终端与文件联动)

<a id="只读查看"></a>

| SFTP | 你可以这样做 |
| :--- | :--- |
| 找文件 | 用目录树、面包屑、最近目录或收藏跳转；筛选当前列表，或按名称和路径递归搜索 |
| 看内容 | 双击只读查看 UTF-8 文本。大日志直接跳到末段，每段 64 KiB，段内可查找。还能格式化小型 JSON，预览 PNG、JPEG、WebP |
| 整理目录 | 新建、删除、拖动移动、合并同名目录。慢速两次单击名称或右键可原地改名；多选按 `F2`，用前后缀、替换或序号批量改名，提交前先预览 |
| 核对属性 | 切换隐藏文件、查看软链接目标、修改权限、统计目录大小。统计包含隐藏项，不跟随软链接 |

[只读查看支持哪些文件？](docs/guide.md#只读查看) · [改名、移动与权限](docs/guide.md#搜索和整理远端文件)

<a id="传输文件"></a>

## <img src="docs/images/transfer.svg" width="32" height="32" align="absmiddle" alt=""> 整批文件交给传输队列

把本机文件或目录拖进文件面板，或从剪贴板粘贴上传。拖到空白处上传到当前目录，拖到文件夹上传到该文件夹；连续拖入会排队，已接收的目标不受后台刷新影响。上传与下载统一显示在传输列表，准备与等待阶段也看得见，切页后继续。下载时可以多选、另存到指定位置，嵌套的空目录也能保留。遇到重名，先看冲突清单，再决定覆盖、跳过或取消。

[![文件上传完成后的进度、速度和结果明细](docs/images/transfers.png)](docs/images/transfers.png)

- **继续做别的事**：切换工具或会话，队列仍在。回来可以看进度、速度和预计剩余时间，取消任务或重试失败项。
- **给其他业务留带宽**：分别限制上传和下载速度。多个任务可以并发，单个大文件也能自动调整请求数；老服务器可切到保守或兼容模式。

重试会重新核对冲突，不会回滚已完成的文件。重启宿主后不支持断点续传。[传输选项 →](docs/guide.md#传输文件)

<a id="外部编辑"></a>

## <img src="docs/images/edit.svg" width="32" height="32" align="absmiddle" alt=""> 用本机编辑器改远端文件

选中配置文件，点 **外部编辑**。远港在运行 DSH 的电脑上打开私有副本。你在本机保存，它会检查版本、尝试回传，结果看 **传输**。

<a id="处理冲突"></a>

**如果同事也按了保存呢？** 远港会暂停回传，列出上次同步、本地、远端三个版本。下图中两个人都改了第 2 行。

<p align="center"><a href="docs/images/conflict.png"><img src="docs/images/conflict.png" width="600" alt="第 2 行的版本冲突：本地 v1.6，远端 v1.5。可另存副本、重载本地或覆盖远端。"></a></p>

不确定保留哪版，就选 **另存副本**，不动服务器。即使只有换行符或 UTF-8 BOM 变了，也会先停下来等你确认。

<a id="外置编辑的覆盖边界"></a>

<details>
<summary><img src="docs/images/conflict.svg" width="22" height="22" align="absmiddle" alt=""> <strong>哪些文件能改？断线或覆盖时怎么保护原件？</strong></summary>

支持不超过 **2 MiB**、全文有效 UTF-8 且不含 NUL 的普通文件。断线保留本地副本，重开后先核对状态。重载本地前备份已落盘的本地修改，覆盖远端前备份远端原件。版本核对不会锁住文件；服务器不支持原子替换时，中断可能需要手动恢复。

[选择编辑器](docs/guide.md#外部编辑) · [三种冲突处理方式](docs/guide.md#处理冲突) · [覆盖与备份边界](docs/implementation.md#外置编辑的覆盖边界)

</details>

<a id="排查进程和网络"></a>

## <img src="docs/images/pulse.svg" width="32" height="32" align="absmiddle" alt=""> 随手看看服务器在忙什么

点底栏看 Linux 主机最近两分钟的 CPU、内存和网络趋势，按需显示分区、切换网卡、复制系统信息。监控复用已保存的 SSH 连接，需要允许 `exec`，不用在服务器上另装采集程序。

- **进程与网络**：从资源排行跳到进程或连接，按用户、进程名、IP 或端口筛选。能确定归属时，可以在进程和连接之间互相定位。
- **分享诊断**：手选指标，预览后复制。摘要省略 IP、名称和命令，仍可能包含端口和进程号，不会自动发给 AI。

[查看监控面板](docs/images/monitor-summary.png) · [读懂采样与排行](docs/guide.md#监控与排障)

<a id="个性化"></a>

## <img src="docs/images/tune.svg" width="32" height="32" align="absmiddle" alt=""> 按你的习惯布置工作台

宽屏下服务器、终端和工具并排，拖动分隔条调宽窄，双击复位。按 `Alt+Shift+R` 收起服务器栏，`Alt+Shift+T` 收起工具，也可以单独放大工具。小窗口里可以在终端和文件之间切换。

- **界面与字体**：中文或英文，浅色、深色或跟随系统。调字体、字重、行高、连字和光标，实时预览终端排版。
- **终端配色**：六套内置方案，也能导入 Ghostty 配色文件。可以让终端跟随界面，也可以像上面的双分屏一样，浅色窗口配深色终端。
- **键鼠与编码**：改快捷键、右键动作、滚轮行数和链接打开方式。支持 UTF-8、GBK、GB18030、Big5 等九种编码，可按主机单独设置。

[布局与快捷键](docs/guide.md#调整工作台) · [主题与字体](docs/guide.md#调整终端阅读体验) · [旧系统编码](docs/guide.md#设置终端按键编码与鼠标)

<a id="从源码安装"></a>

## <img src="docs/images/setup.svg" width="32" height="32" align="absmiddle" alt=""> 安装远港

远港是 **DeepSeek Harness（DSH）的插件**。如果侧栏已经有 **远港 ShellDock**，直接[开始连接](#连接服务器)。

**DSH 版本支持（1.1.3）**：按实际运行时版本判断，Desktop 安装包版本号可能不同。

| DSH 运行时系列 | 已核查并声明支持的版本 |
| :--- | :--- |
| 0.2.3 | `alpha.1`～`alpha.4` |
| 0.3.0 | `alpha.1`、`rc.1`～`rc.5` |
| 0.4.0 | `alpha.1`～`alpha.3`、`rc.1`～`rc.2` |
| 0.4.1 | `alpha.1` |

16 个版本均通过官方组件的 Host 与客户端隔离契约检查；这不是逐版完整 Desktop 验收。0.2.2 及更早版本不支持，未列出的版本暂不放行。[核查依据、运行要求与验证边界 →](docs/compatibility.md)

### 从 npm 安装

将下面这句话发给 DSH 助手，由插件管理器安装并启用：

> 请从 npm 官方仓库安装并启用 `dsh-shelldock@1.1.3`。

无需克隆仓库或在本机编译。包内已包含客户端构建产物；它是 DSH 插件，普通项目中的 `npm install` 不会自动把入口加入 DSH。

从旧的 `@local/shelldock` 本地包升级时，先[备份数据](#数据与备份)，再让插件管理器替换旧包，避免同时启用两个版本。保留原有本机存档、凭据和私钥；本次版本不做数据格式迁移。

[npm 包](https://www.npmjs.com/package/dsh-shelldock) · [版本说明与下载](https://github.com/winson-young/dsh-shelldock/releases/tag/v1.1.3)

### 从源码构建

在运行 DSH 的电脑上准备好 Git、Node.js 和 npm。以下命令在 Node.js 24.22.3 下验证，DSH 运行时须在上表的支持名单中。升级前请先[备份数据](#数据与备份)。

```bash
git clone https://github.com/winson-young/dsh-shelldock.git
cd dsh-shelldock
npm ci
npm run build:client
node -p "process.cwd()"
```

最后一行会打印完整目录。把下面的路径换成它，发给 DSH 助手：

> 请用插件管理器安装并启用 `D:\Projects\dsh-shelldock` 里的本地插件。

按安装结果提示操作，保留源码目录。插件会对当前 DSH 配置下的所有会话生效。

<a id="数据与备份"></a>

## <img src="docs/images/storage.svg" width="32" height="32" align="absmiddle" alt=""> 本机存档与备份

**先备份，再升级。** 在 **更多操作 → 存储管理** 创建备份，选中刚才那份，核对时间并校验。当前测试版只打开和恢复 schema 4 的存档，不自动迁移旧测试库。[旧库处理与数据目录 →](docs/guide.md#存档与升级)

| 数据 | 存放位置 |
| :--- | :--- |
| 连接配置、命令库、共享草稿 | 本机 SQLite。命令和草稿是明文，本机历史也是明文，别写密码或令牌 |
| 已保存的密码与私钥口令 | DSH 凭据服务。数据库备份不能替代凭据和私钥备份 |
| 环境、标签和收藏 | 当前浏览器站点。换浏览器或恢复存档后，请重新核对生产标记 |

---

<p align="center"><img src="icon.svg" width="32" alt=""><br><a href="docs/guide.md">完整手册</a> · <a href="docs/implementation.md">实现与实测</a></p>

演示使用隔离工作台和示例数据，步骤条与拖动指示为后期标注。冲突和传输截图来自早期版本。桌面兼容性与长时间运行仍在验证中。

ShellDock 以 [MIT 许可证](LICENSE) 开源；欢迎阅读 [贡献指南](CONTRIBUTING.md) 参与改进，安全问题请按 [安全策略](SECURITY.md) 私密报告。
