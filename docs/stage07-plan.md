# Stage 07 · 终端体验与操作效率

**2026-12-29 · V1.0 / P0 · 07.1–07.3 已实现，下一批 07.4。** [前置可靠性复核](release-gates.md)与[隔离回环验证](implementation.md)已有结果。下表是验收口径，不表示真实桌面已全部通过。

[产品路线](roadmap.md) · [开发旅程第七站](shelldock-journey.html#stage-07) · [第六站已交付能力](stage06-status.md) · [原始验收](requirements/acceptance.md)

## 07.1 · 查找终端输出，读完再回到底部

[工作台](../src/client/app.js)已有分屏、全屏和命令面板，[终端缓冲区](../src/client/terminal-core.js)已有主屏历史。命令面板搜索服务器、会话与操作；07.1 已实现的是**在当前分屏的屏幕和回滚内容里找文字**。

| 场景 | 如何验收 |
| --- | --- |
| [TERM-02](requirements/acceptance.md#term-02) 查找 | `Ctrl+Shift+F`（macOS `Cmd+F`）打开，选中文本可直接带入。默认按字面匹配，支持区分大小写和全词；正则后置。高亮全部命中，显示当前序号和总数。`Enter` / `F3` 向更早输出循环，加 `Shift` 反向。无匹配显示 0，特殊字符不误判。 |
| 焦点隔离 | 两分屏分别搜不同词，各自保留查询和位置。快捷键只影响焦点分屏；`Esc` 或“完成”清除本屏高亮并还焦终端。联验 [SES-12.AC2](requirements/acceptance.md#ses-12)，不重复计数。 |
| 持续输出 | 上翻或定位旧命中后暂停跟随，仍接收新输出。追加 128 行时阅读位置不跳，提示新增行数；点提示回到底部并恢复跟随。历史已被回滚上限淘汰时更新计数，不保留失效命中。 |
| [TERM-03](requirements/acceptance.md#term-03) 全屏复核 | `Ctrl+Shift+Enter`（macOS `Cmd+Enter`）切换，显示当前会话全部分屏。查找栏关闭后，活动 Vim 收到 `Esc`，断开或无 Shell 时 `Esc` 退出全屏。系统退出时同步还原；原本已系统全屏时保留。双窗口互不影响，退出后原布局和输出仍在。 |

**本批结果**：两路回环 SSH 已验证独立查找、选区预填、计数与还焦；读旧命中时追加 128 行未跳位。已测同一浏览器双页面独立切换应用内全屏和分屏放大还原。系统全屏归属仅有自动化用例，真实桌面双窗口、系统退出和 Vim 按键留待实测。[复演明细](implementation.md) · [自动化回归](../test/stage07-terminal-search.test.js)

## 07.2 · 命令草稿与本机历史

- **[TERM-04](requirements/acceptance.md#term-04) 输入**：[命令栏](../src/client/command-bar.js)已支持显示开关、F6 聚焦与返回、按分屏保留草稿和多行编辑。始终显示目标主机、账号和分屏；多行粘贴先预览，取消不发送，确认前目标失效或变化时停止。空白、连接中、断开均不可发送。
- **[TERM-06](requirements/acceptance.md#term-06) 历史**：本机按主机隔离命令栏已发送的单行命令，支持前缀与模糊搜索、按词插入、收藏、关闭记录和单主机清空。选历史默认只填入，不执行。不得记录终端原始按键、密码提示输入或标为敏感的命令；控制字符和非法行不可插入。
- **远端历史默认关闭**。用户按主机主动启用后才读取 Bash/Zsh 历史，每次连接最多读取一次；失败不影响本机历史。清空本机历史不改远端。这是对原 AC3 的修订，不沿用旧通过数。

**本批结果**：双主机、三路 Shell 隔离回环已验证切换后草稿保留、发送目标、历史隔离、敏感跳过、选词填入和两种多行粘贴路径。远端样本只读两次（Bash、Zsh 各一次），同一连接再次打开不增加读取。详见[实现记录](implementation.md)和[保护用例](../test/stage07-command-input.test.js)。未在真实 Desktop 签收。

## 07.3 · 字体、配色与阅读

- **[TERM-07](requirements/acceptance.md#term-07)**：[终端偏好](../src/client/terminal-preferences.js)提供本机常用等宽字体检测、逗号回退栈、6–48 px 字号、0.8–2 倍自然行高、五档字重与连字。`Ctrl` / `⌘` 加 `+`、`-`、`0` 只缩放当前分屏。改色不影响缩放，取消排版草稿还原缩放，提交排版变更后复位。
- **[TERM-08](requirements/acceptance.md#term-08)**：[六套内置配色](../src/client/terminal-display.js)为 Quiet Harbor Dark、Quiet Harbor Light、Midnight、Deep Ocean、Graphite、Paper。固定默认 Dark，跟随模式默认 Light / Dark，替代原始目录的 Tomorrow 系列默认项。支持搜索、16 色预览、[本机 Ghostty 配色](../src/host/terminal-themes.js)、主题缺失回退与恢复默认。

**本批结果**：三路 Shell 回环已验证排版、独立缩放、新建分屏继承、配色跟随与撤销，SQLite 重开与旧快照另有[自动化验证](../test/stage07-display-settings.test.js)。实际系统字体、输入法及全屏交互程序仍需在真实 Desktop 复验，见[验证记录](implementation.md)。

## 07.4 · 补全、鼠标与按键

| 范围 | 交互和验收重点 |
| --- | --- |
| [TERM-05](requirements/acceptance.md#term-05) 命令栏补全 | 从旧 Stage 14 提前。只在命令输入框触发，优先路径补全，终端 `Tab` 仍交给 Shell。中文、空格可正确插入，控制字符不可插入；无 SFTP 时允许直接输入。 |
| [TERM-10](requirements/acceptance.md#term-10) 编码与按键 | [终端服务](../src/host/terminal.js)已有 UTF-8、GB18030 流式解码，但 GB18030 输入仍将非 ASCII 字符替换为 `?`。补齐双向中文、分片输出、退格与 Delete 映射，设置改变不得破坏现有会话。 |
| [TERM-11](requirements/acceptance.md#term-11) 光标与鼠标 | 已有三种光标、选中复制与右键粘贴。补 URL/路径识别、选区菜单、滚轮与鼠标接管，验证 Vim 等程序仍可用。选区可交给第九站的快捷命令收藏入口，不直接执行。 |
| [TERM-12](requirements/acceptance.md#term-12) 快捷键 | 已有固定快捷键；补查看、修改、冲突检测、保留键和复位。明确立即生效或重连生效，验证焦点切换、系统保留键与 Shell 控制键不冲突。 |

## 07.5 · 终端质量专项

不是另加一组偏好。以可重复的输入与回放验证前四批：中文输入法组合与取消、宽字符和 Emoji、UTF-8 / GB18030 双向输入输出、Vim / top / htop / tmux、快速输出、窗口缩放重排、断线重连与多分屏长稳。记录每次失败的窗口、分屏、编码、输入序列与脱敏样本；性能和资源判据见[发布门槛](release-gates.md)。

## 范围变化与追溯

原第七站 16 项 / 48 条 AC，移出 6 项内置编辑和 1 项外部编辑边界，移入 1 项命令栏补全。新版对应[原始目录](requirements/catalog.json) **10 项 / 30 条 AC**，仅作追溯；新增体验与质量专项另验，不自动计入原始通过数。

**不开发内置编辑器。** 文件工作流归[第九站](shelldock-journey.html#stage-09)：查看只读，不开启保存监听或回传；编辑显式交给宿主电脑上的外部编辑器，沿用[保存回传保护](stage05-status.md)。`LINK-08` 在该站核对大文件、二进制、编码和换行边界；原 `EDIT-*` 内置编辑条款退出主线，历史编号和证据保留。
