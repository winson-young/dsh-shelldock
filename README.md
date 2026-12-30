<h1 align="center">
  <img src="docs/images/harbor.png" width="100%" alt="ShellDock 远港 · DeepSeek Harness 的 SSH 工作台">
</h1>

<p align="center"><strong>远港 ShellDock</strong> 把 SSH 终端、SFTP 文件管理和 Linux 监控放进同一个 DeepSeek Harness 窗口。</p>

<p align="center"><a href="#从源码安装"><strong>安装远港</strong></a> · <a href="#连接服务器">连接服务器</a> · <a href="#导入已有连接">导入连接</a> · <a href="docs/guide.md">使用手册</a></p>

<p align="center"><picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/workbench-logs.png">
  <img src="docs/images/terminal-to-files.gif" width="100%" alt="终端切到 /srv/api/logs，右侧随即列出日志。把 app.log 拖到 grep WARN 后面，检查路径并回车，筛出两条慢请求。">
</picture></p>

<p align="center"><strong>一个目录，不用找两遍。</strong> 终端切到哪，文件面板就跟到哪。把文件拖进命令栏，只填路径，不执行。</p>

<p align="center"><a href="docs/images/workbench-logs.png">工作台全景</a> &nbsp;·&nbsp; <a href="#终端速查">复制与快捷键</a> &nbsp;·&nbsp; <a href="#排查进程和网络">进程与网络</a></p>

<a id="终端与文件联动"></a>

## 12:06，搜索接口慢了两次

一次 **810 ms**，一次 **960 ms**。`grep WARN` 筛出了这两条告警。想看看前后还发生了什么？

<a id="只读查看"></a>

双击右边的 `app.log`，就能只读查看。遇到大日志，点 **末段** 再按 `Ctrl+F` 查 `12:06`。每段 64 KiB，查找只看当前段，无须下载整个文件。

<a id="搜索和整理远端文件"></a>

**文件藏得深？** 在终端选中路径，右键 **在文件中定位**。只记得名字，就用 **搜索名称或路径**，连子目录一起找。

<a id="传输文件"></a>

**要留一份？** 选中文件点 **下载到…**，切回终端接着查。进度在 **传输** 里。

[目录跟随的条件](docs/guide.md#终端与文件联动) · [批量改名与权限](docs/guide.md#搜索和整理远端文件) · [上传、限速与重试](docs/guide.md#传输文件)

<a id="快捷命令与共享草稿"></a>

## 另外三台也慢吗？

把刚才的查询存成一张命令卡片，下次换个关键词就能用。在 **命令** 里新建分组和命令，勾选 **启用参数模板**：

```sh
grep -n -- {{关键词}} {{文件}}
```

填入关键词和文件名，远港会给参数加上引号。发送之前，你看到的是：

```sh
grep -n -- 'WARN' '/srv/api/logs/app.log'
```

1. **先试一台。** 选 **仅填入**，命令停在当前分屏。按回车才发送。
2. **再选三台。** 在命令页点 **发送到 → 勾选…**，选另外三个会话。即使一台开了四个分屏，这个会话也只收一份。
3. **核对清单。** 首次批量发送会列出账号、地址、环境和分屏。标为生产的目标每次都需要额外确认。

送达不等于执行成功。重试之前，先看看各台终端的输出。[分屏草稿和共享草稿的区别 →](docs/guide.md#快捷命令与共享草稿)

<a id="排查进程和网络"></a>

## 谁在占带宽？

点底栏网速，看最近两分钟的趋势。如果是服务器在往外发数据，点 **上传排行**。选中一条 TCP 连接，只要能识别归属，就可以直接跳到对应进程。

<p align="center"><img src="docs/images/monitor-summary.png" width="636" alt="监控面板：按 CPU 或内存查看进程，按上传或下载速度查看网络连接。"></p>

**进程号会被重复使用。** 所以远港还会核对启动时间。原进程退出后，不会把你带到一个碰巧同号的新进程。

要请同事一起看？用 **选取诊断摘要** 挑几项指标，预览后复制。摘要不带 IP、名称和命令，仍可能包含端口和进程号。不会自动发给 AI。

> 监控通过已保存的 Linux SSH 连接执行只读命令，需要允许 `exec`，无须安装采集程序。[怎么看这些读数？](docs/guide.md#监控与排障)

<a id="外部编辑"></a>

## 同事比你先按了保存

点 **外部编辑**，就能用熟悉的编辑器改远端配置。平时保存后，远港会自动尝试回传。这次你把版本改成 `v1.6`，同事却刚把服务器上的版本改成了 `v1.5`。

<a id="处理冲突"></a>

**远港会暂停回传。** 在 **传输 → 查看差异 / 处理冲突** 里，你能看到分歧就出在第 2 行。

<p align="center"><a href="docs/images/conflict.png"><img src="docs/images/conflict.png" width="600" alt="第 2 行的版本冲突：本地 v1.6，远端 v1.5。可另存副本、重载本地或覆盖远端。"></a></p>

拿不准就选 **另存副本**，先把自己的修改留在本机，不动服务器。哪怕只是编辑器把 LF 换成了 CRLF，远港也会等你确认。

<a id="外置编辑的覆盖边界"></a>

<details>
<summary><strong>哪些文件能改？备份能保护什么？</strong></summary>

编辑器运行在 DSH 所在的电脑上。可编辑不超过 **2 MiB**、不含 NUL 字节的有效 UTF-8 普通文件。本地保存后，请在 **传输** 中确认回传结果。

解决冲突时，重载本地会先备份已落盘的本地修改，覆盖远端会先备份远端原件。版本核对不能锁住文件；服务器不支持原子替换时，中断可能需要手动恢复。

[选择外部编辑器](docs/guide.md#外部编辑) · [覆盖与备份的边界](docs/implementation.md#外置编辑的覆盖边界)

</details>

## 从源码安装

远港是 **DeepSeek Harness（DSH）的插件**。如果侧栏已经有 **远港 ShellDock**，直接[开始连接](#连接服务器)。

在运行 DSH 的电脑上准备好 Git、Node.js 和 npm。以下命令在 Node.js 24 下验证。DSH 运行时须满足 `^0.3.0-rc.4 || ^0.4.0-rc.1`。升级前请先[备份数据](#数据与备份)。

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

## 连接服务器

**只连一次。** 从 DSH 侧栏打开 **远港 ShellDock**，按 `Ctrl+Shift+K`，输入 `用户名@主机:端口`，选 **临时直连**。请把示例地址换成你的服务器。

<p align="center"><img src="docs/images/quick-connect.png" width="580" alt="在命令面板输入 ops@192.0.2.10:2222，选择临时直连。"></p>

密码只填在随后的密码框里。临时连接不保存主机、密码或本机命令历史，也不启用跳板、监控和受管外部编辑。

**常用服务器。** 点 **新建连接**，填名称、地址、SSH 端口（通常是 `22`）和用户名。选择密码、私钥文件或 SSH Agent，保存后双击主机。

用标签页切换主机，用分屏同时看日志和跑命令。可以用[环境标记和筛选](docs/guide.md#识别生产环境)把测试机和生产机分开。

> 首次连接时，通过可信渠道向管理员核对主机指纹。不一致就取消。连上 Linux 后，试试 `whoami` 和 `pwd`，确认登录账号与当前目录。

### 导入已有连接

打开 **连接管理器 → 导入连接…**，先预览再勾选。

- **Xshell**：选择 `Sessions` 目录、`.xsh` 文件或未加密的 ZIP 型 `.xts`。
- **FinalShell**：选择 `conn` 目录或 `*_connect_config.json`。
- **OpenSSH 与表格**：选择 `config`、CSV、TSV、TXT 或 JSON。Excel 请先另存为 CSV。

不会解密第三方密码，也不会覆盖重复连接。不要上传私钥，导入后在连接设置里重新指定。[导入细节与限制](docs/guide.md#导入连接)

## 终端速查

<details>
<summary><strong>复制、粘贴、找回一闪而过的报错</strong></summary>

**复制输出**：拖选后按 `Ctrl+Shift+C`，或右键 **复制**。习惯松手就复制？打开 **选项中心 → 终端 → 选中即复制** 并保存。右键 **全选** 只选当前可见内容。Vim 或 tmux 接管鼠标时，按住 `Shift` 拖选。`Ctrl+C` 留给中断命令。

**粘贴前想先看看**：按 `F6` 切到命令栏，再按 `Ctrl+Shift+V` 粘贴。直接往 Shell 粘贴带换行的内容，确认后可能立即执行。

**找回一闪而过的报错**：`Ctrl+Shift+F`（Mac `⌘F`）查当前分屏的输出，`Enter` 找更早的匹配，`Esc` 回到终端。

</details>

## 数据与备份

<details>
<summary><strong>密码存在哪？升级前要备份什么？</strong></summary>

保存的登录密码和私钥口令交给 DSH 凭据服务。**命令库、共享草稿和本机历史是明文**，请勿写入密码或令牌。主机环境、标签与收藏保存在当前浏览器站点，换浏览器后要重新核对生产标记。

升级前在 **更多操作 → 存储管理** 创建并校验备份。当前测试版只支持 schema 4，不自动迁移旧测试库。数据库备份不能替代凭据和私钥备份。[旧库处理方法](docs/guide.md#存档与升级)

</details>

---

<p align="center"><img src="icon.svg" width="32" alt=""><br><a href="docs/guide.md">完整手册</a> · <a href="docs/roadmap.md">路线图</a> · <a href="docs/implementation.md">实现与实测</a> · <a href="docs/release-gates.md">发布门槛</a></p>

演示基于隔离客户端与示例数据，另加步骤和拖动指示。冲突图为早期版本。桌面兼容性与长时间运行仍在验证中。
