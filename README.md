<h1 align="center"><img src="icon.svg" width="38" height="38" alt="" align="middle"> ShellDock · 远港</h1>

<p align="center">DeepSeek Harness 的 SSH 工作台。在同一个窗口切换服务器、运行命令、传文件，用熟悉的编辑器改远端配置。</p>

<p align="center">
  <a href="#连接服务器"><img src="docs/images/connect.svg" width="24" height="24" align="middle" alt=""> 连接服务器</a> &nbsp; · &nbsp;
  <a href="#传输文件"><img src="docs/images/transfer.svg" width="24" height="24" align="middle" alt=""> 传输文件</a> &nbsp; · &nbsp;
  <a href="#外部编辑"><img src="docs/images/edit.svg" width="24" height="24" align="middle" alt=""> 外部编辑</a> &nbsp; · &nbsp;
  <a href="#处理冲突"><img src="docs/images/conflict.svg" width="24" height="24" align="middle" alt=""> 处理冲突</a>
</p>

![默认三栏工作台：左侧查看监控和切换会话，中间是全高 SSH 终端，右侧并排显示 SFTP 目录树和文件列表](docs/images/workbench.png)

图中同时连着开发机和预发布机。**执行命令前，先看中间的终端标题**，确认当前主机。右侧的目录树和文件列表跟随当前会话，查文件时不用缩短终端。

## 调整工作台

点右上角 **布局与尺寸**，面板会在顶栏下方展开。按 <kbd>Esc</kbd> 或点击面板外部即可关闭。

- **想用图中的三栏布局**：新工作台默认选中 **面板在右**。升级后会保留已保存的布局；选 **面板在右** 只改位置，选 **全部恢复默认** 会同时重置尺寸、收起和隐藏状态。
- **想让终端更宽**：拖动终端和文件区之间的分隔条，宽度会保存在本机。双击分隔条恢复自动宽度。也可以点 **隐藏右栏**，需要时再点右边的窄条展开。
- **想把文件区放回终端下方**：选 **面板在下**。还可以用三个位置下拉框，分别调整监控、会话和工具面板。

![右上角的布局与尺寸面板：面板在右已选中，下方是尺寸滑块、位置选择和恢复默认按钮](docs/images/layout.png)

## 连接服务器

已安装插件？从 DSH 侧栏打开 **远港 ShellDock**。首次使用可先看[从源码安装](#从源码安装)。

1. 在左下角点 **新建连接**，填写主机地址、端口和用户名，选择密码或私钥认证。
2. 保存后双击主机，或选中后按 <kbd>Enter</kbd>。首次连接时，先通过可信渠道核对服务器指纹，匹配后再信任。
3. 在终端输入 `whoami` 或 `pwd` 确认用户和目录。要再连一台，点 **＋ 空白标签**，原会话会保留。

终端里 <kbd>Tab</kbd> 用于 Shell 补全，<kbd>F6</kbd> 将焦点移到命令输入框。重连会启动新的 Shell，不会恢复之前运行的命令。

## 传输文件

文件名左侧的[分类图标](docs/images/file-types.png)根据名称和扩展名显示，不读取文件内容。软链接始终显示链条，失效时显示红色断链。

在 **文件** 页打开目标目录，点 **上传文件…** 或 **上传文件夹…**。下载时选中文件，点 **下载到…** 指定位置。遇到同名文件，先核对目标再决定是否覆盖。

![传输队列：一个 128 KB 的文件已上传，进度为 100%，下方显示实际写入结果](docs/images/transfers.png)

切到 **传输** 看进度、取消任务或重试失败项。切换工具页不会清空队列，但重启宿主后不会续传。

## 外部编辑

右键远端文本文件，选择 **用外部编辑器打开**。ShellDock 会在运行 DSH 的电脑上创建私有副本。保存后，内容有变化才会尝试自动回传。**编辑器打开不代表已上传**，可在 **传输** 页查看当前连接的编辑记录。

- 支持不超过 **2 MiB** 的 UTF-8 文本，不包含 NUL 字节。
- Windows 默认用记事本。要换程序，打开 **选项中心 → 传输 → 外部编辑器程序 → 浏览…**，选好后点 **应用并保存**，下次打开生效。
- 如图，地址栏左边可以切换盘符，也能直接输入 `D:` 回车。这里浏览的是 **DSH 宿主电脑**，不是 SSH 服务器。

![选择外部编辑器程序：盘符下拉框和地址栏都已切换到 D 盘](docs/images/editor-drive.png)

## 处理冲突

本地和远端都改过时，自动回传会暂停。点 **查看差异 / 处理冲突**。下图中，两端都改了第 2 行：本地写的是 v1.6，远端已经更新到 v1.5。

![冲突对话框显示上次同步、本地和远端三个版本，以及第 2 行的内容差异](docs/images/conflict.png)

| 你想保留什么 | 选择 | 结果 |
| --- | --- | --- |
| 还没决定 | **另存副本** | 在宿主电脑多存一份本地内容，不写远端，回传仍暂停。 |
| 服务器上的版本 | **保留远端并重载本地…** | 确认后先备份已落盘的本地修改，再用远端内容更新副本。 |
| 编辑器里保存的版本 | **覆盖远端…** | 确认后先备份远端原件，复核版本再尝试替换。 |

> 不确定时按 <kbd>Esc</kbd>，两边都不会被改写。重载前请自行保留编辑器中尚未保存的内容。若服务器不支持原子替换，请先阅读[回传风险与备份边界](docs/implementation.md#外置编辑的覆盖边界)。

## 从源码安装

需要 DeepSeek Harness。兼容范围为 `^0.3.0-rc.4 || ^0.4.0-rc.1`，以 DSH 运行时版本为准。以下在 Node.js 24 下验证。

```bash
git clone https://github.com/winson-young/dsh-shelldock.git
cd dsh-shelldock
npm ci
npm run build:client
```

在 DSH 中请助手安装本地插件，提供仓库根目录的**绝对路径**，例如：

> 请用插件管理器安装并启用 `D:\Projects\dsh-shelldock` 里的本地插件。

把示例路径换成你的实际目录。安装作用于当前 DSH 配置下的所有会话。开发时可运行 `npm run check` 和 `npm test`。

---

[实现与验证记录](docs/implementation.md) · [开发旅程](docs/shelldock-journey.html) · [需求清单](docs/requirements/feature-inventory.md) · [验收标准](docs/requirements/acceptance.md)

截图来自实际运行的 ShellDock 客户端，使用隔离宿主、回环 SSH 和示例数据。图片仅裁切取景，不含真实服务器资料。
