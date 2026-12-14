# RepoSpace 入门图解

[返回中文首页](../README.zh-CN.md) · [看 58 秒演示](assets/gemini-devmode.mp4) · [遇到问题](#遇到问题)

**让 Gemini 读到你刚保存的本地文件。** 你在电脑上改一条取书提醒，点保存，再问 Gemini 几点去取书。如果它能读出你刚改的时间，就说明连接成功了。全程不用写代码、学 Git 或安装 Docker。

**准备好一台电脑、Chrome 浏览器和能使用 [Gemini 网页版](https://gemini.google.com/) 的账号。** 下面按 Windows 和 macOS 说明。只选一种接入方式即可。

| 你想怎么用 | 跟着哪里做 |
| --- | --- |
| 第一次试用，不想配置云服务 | **推荐**。按第 1 至 6 步操作，用第三方 Chrome 扩展连接本机。无需开通 Gemini DevMode。 |
| 已经开通 Gemini DevMode，想和视频里的操作一致 | 先做第 1、2 步，再看[免扩展接入](#免扩展接入)。需要自己的 Cloudflare 中继。 |

> 练习时只选下面的示例文件夹。即使项目只在本机监听，Gemini 仍会收到工具返回的内容。不要选整个桌面、用户主目录或存放密钥的文件夹。

## 1. 下载程序，准备一份练习文件

1. 打开 [Node.js 下载页](https://nodejs.org/zh-cn/download)，选 **24.x LTS** 和你的操作系统。Windows 下载 `.msi`，macOS 下载 `.pkg`，双击安装。已有 Node.js 22.18 及以上的 22.x、24.x 或 26.x 可以跳过。
2. 在本项目的 GitHub 首页点绿色 **Code → Download ZIP**。下载后先解压，打开能同时看到 `package.json`、`start.cmd`、`start.sh` 的那一层。下文称它为**程序目录**。
3. 在程序目录中打开 `examples`，把里面的 **`first-project` 整个文件夹**复制到桌面。它就是接下来要分享给 Gemini 的**练习目录**。

打开桌面上的 `first-project`，里面应该只有 [note.txt](../examples/first-project/note.txt)。如果你用的是旧版，也可以手动新建这个文件夹和纯文本文件，写入下面这行。

```text
周六下午三点，去海棠书店取书。
```

## 2. 启动管理页面 Studio

回到**程序目录**，按你的系统选一行操作。

| 系统 | 操作 |
| --- | --- |
| Windows | 双击 `start.cmd`。如果系统隐藏了扩展名，选类型为「Windows 命令脚本」的 `start`。 |
| macOS | 按 ⌘ + 空格，搜索并打开「终端」。输入 `cd`，按一下空格，把**程序目录**拖入终端，按回车。再输入 `npm run up`，按回车。 |

后面如果需要「在程序目录运行命令」，Windows 可以在文件资源管理器里打开程序目录，点击地址栏，输入 `cmd` 后按回车。Mac 沿用上面的拖入目录方法。

首次运行会联网安装依赖、构建页面。**保留这个窗口**，下文叫它「窗口 A」。看到 `Local URL (auto sign-in)` 后，浏览器通常会自动打开 Studio。页面左上角可能仍显示旧名 **MCP RepoBridge**。

**如果页面没打开**，把窗口 A 中 `Local URL (auto sign-in)` 后面的完整链接复制到浏览器。它只能使用一次，5 分钟内有效。若链接失效，打开同一窗口的 `Direct URL`，将这次启动打印的 `Access Token` 粘到「本地访问 Token」。这些信息只在本机使用，不要发给 AI 或贴到截图里。

已经有 Gemini DevMode 并且想走视频里的方式？现在跳到[免扩展接入](#免扩展接入)。其他人继续下一步。

## 3. 让 Studio 只开放练习目录

在左侧 **我的项目** 旁点 **＋**（添加映射项目）。如果已有一个和程序目录同名的项目，也请点 **＋** 新建。

![Studio 左侧的“我的项目”一行，最右边是添加按钮](assets/guide/add-project.png)

**① 选择目录。** 点「选择文件夹」，选桌面上的 `first-project`。如果没有弹出选择窗口，Windows 可右键文件夹选择「复制文件地址」，粘贴后去掉首尾双引号。Mac 可选中文件夹，按 ⌥ + ⌘ + C 复制路径。端口保留自动分配的值。

![选择目录，点击路径框右侧的选择文件夹](assets/guide/folder.png)

看到「目录已就绪」后点 **下一步**。练习目录显示「非 Git」、Docker 未安装或未启动，都可以继续。

**② 接入客户端。** 选第一项 **Gemini Web / AI Studio（经 MCP-SuperAssistant）**，点「下一步」。

![接入客户端，选第一项 Gemini Web / AI Studio](assets/guide/client.png)

**③ 权限安全。** 选第一项 **极致只读**。这样 AI 可以读你的练习文件，不能修改它或执行命令。点「下一步」。

![权限安全，选择极致只读](assets/guide/permission.png)

**④ 网络与启动。** 选 **仅本机 127.0.0.1**，检查摘要里的项目名是 `first-project`、安全模式是「极致只读」。点 **创建并立即启动**。

![网络与启动，选择仅本机并在右下角创建并立即启动](assets/guide/start.png)

**检查一下**　选中左侧的 `first-project`，打开「快速接入」。步骤 1「服务端点」应显示绿色的 **运行中**。这里的端口由系统分配，和图里不同也正常。

## 4. 连接 Chrome 扩展

这一步需要两个配套工具。Chrome 扩展在网页里显示工具调用，另一个小程序在本机转发请求。它们都来自独立的第三方项目 [MCP SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant)。请先查看扩展申请的权限，确认信任后再安装。

### 在 Studio 里复制启动命令

1. 进入 **快速接入 → 步骤 2**，保留 **HTTP（推荐）**，点 **一键写入配置文件**。
2. 看到「已写入」后，找到 **2B · 在终端运行本地代理**，点该行右侧的 **复制**。上面的 **2A** 是配置内容，请跳过。无需点「显示明文」。
3. **新开一个窗口 B**。Windows 按 Win + R，输入 `cmd` 后回车。Mac 在终端按 ⌘ + N。粘贴刚复制的整条命令，按回车，保持窗口运行。

![步骤 2 上方是写入配置文件按钮，下方 2B 右侧是复制按钮。图中已遮住配置和命令。](assets/guide/proxy.png)

### 在 Gemini 网页里连接

1. 用 Chrome 打开 [MCP SuperAssistant 扩展安装页](https://chromewebstore.google.com/detail/mcp-superassistant/kngiafgkdnlkgmefdafaibkibegkcaef)，添加扩展。打开或刷新 [Gemini](https://gemini.google.com/)，从浏览器工具栏的拼图图标打开扩展侧栏。
2. 点侧栏的连接状态（通常显示 **Disconnected**），传输方式选 **Streamable HTTP**，粘贴下面这行地址，点 **Connect**。

```text
http://localhost:3006/mcp
```

3. 看到 **Connected** 后打开 **Tools**。找到 `mcp-repobridge.read_file`。练习时只保留这个工具即可，取消勾选 `browser_*` 等无关工具，先用手动确认。

**容易填错的地方**　窗口 A 的登录地址用于管理 Studio。项目自己的地址已由 Studio 写进配置。上面这个带 `3006` 的地址才是扩展连接本地代理时要填的。

## 5. 让 Gemini 读两次文件

在 Gemini 新开对话。**用扩展的读者**，先点输入框附近的 **MCP**，用 **Insert** 或附件按钮添加工具使用说明。看到输入框里出现 **MCP Instructions** 后，和下面的问题一起发送。用 Gemini DevMode 的读者只需用 `@` 选中项目。

> 请调用 read_file 读取项目根目录的 note.txt，原样返回文件里的那一行。如果没有读到，请直接告诉我，不要猜。

出现工具卡片时，核对工具是 `read_file`、路径是 `note.txt`，再点 **Run**。若结果停在卡片里，点 **Insert** 把结果放入输入框，再发送给 Gemini。

**第一次**应该读到「周六下午三点，去海棠书店取书。」接下来用记事本或文本编辑打开**桌面副本**里的 `note.txt`，把「三点」改成「五点」，按 Ctrl + S 或 ⌘ + S 保存。保持文件名不变。

再发一条消息。

> 我刚保存了文件。请重新调用 read_file 读取 note.txt，不要沿用上次的回答。现在几点去取书？

**第二次**看到新的工具调用，返回内容里有「下午五点」，就成功了。不用上传文件，也不用重启服务。

## 6. 换成自己的项目，或结束使用

- **换项目**　先在扩展里断开连接，在窗口 B 按 Ctrl + C 停止代理。回 Studio 选中练习项目，点「停止服务」。再从第 3 步开始，选你自己的项目文件夹，重新写入配置并用新项目的 **2B** 命令启动代理。
- **结束使用**　按上面的顺序断开扩展、停止代理和项目，最后在窗口 A 按 Ctrl + C 退出 Studio。只关浏览器标签页，终端里的程序可能还在运行。
- **下次使用**　按第 2 步打开 Studio，选中已有项目，点「启动服务」。按第 4 步重新写入配置、启动代理并连接扩展。无需再次添加同一目录。

## 免扩展接入

这条路线对应[视频中的接入流程](assets/gemini-devmode-full.mp4)。需要账号可用的 [Gemini DevMode](https://gemini.google.com/devmode) 和自己管理的 Cloudflare Worker。确认能添加自定义应用再继续。**使用这条路线无需运行窗口 B 的代理。**

1. **准备中继。** 已有可用的 RepoSpace Worker 可以跳过部署。首次部署请先阅读 [Worker 部署说明](13-worker-relay.md#deploying-the-worker)。在程序目录另开终端，运行 `npm run relay:deploy`，按提示登录 Cloudflare。它会在你的账户下部署服务。将输出的 Worker 地址、管理员令牌和授权密码分别存入密码管理器。
2. **添加项目。** 在 Studio 点「＋」，选练习目录，第二步改选 **Gemini 官方 DevMode / Connected Apps**，第三步保留 **极致只读**。第四步选 **Cloudflare Worker Relay** 和 **OAuth 2.1 + PKCE**。填自己的 Worker Base URL，核对域名，确认它属于自己，再用 `RELAY_ADMIN_TOKEN` 配对。点「创建并立即启动」。
3. **复制项目地址。** 在「快速接入」里找到 **MCP Server URL**，复制包含 `/mcp/` 和项目标识的完整地址。不要复制 Worker 首页、视频里的示例地址或 Studio 登录链接。
4. **在 Gemini 添加应用。** 打开 DevMode，选择 **Create new**，粘贴项目地址。首次可把 **Additional settings** 留空。只有使用预注册客户端时，才像视频里那样填写该项目的 Client ID 和 Secret。
5. **授权并试读。** 点 **Next**，核对权限后点 **Connect**。跳转后先确认是自己的 Worker 域名，再在该页面输入 **`RELAY_ADMIN_PASSWORD`**。回到 Gemini，用 `@` 选择刚连接的项目，按[第 5 步](#5-让-gemini-读两次文件)试读。用完后在 Studio 停止项目。若不再使用该连接，可在「快速接入」的授权会话管理里吊销授权。

## 遇到问题

| 看到的情况 | 先试这一步 |
| --- | --- |
| 找不到 `node`、`npm` 或 `npx` | 安装 Node.js 后关闭并重开终端。分别运行 `node -v` 和 `npm -v`，确认两条都有版本号。 |
| 找不到 `package.json` | 回到解压后的程序目录。不要在桌面的练习目录运行 `npm run up`。 |
| Studio 提示端口已占用 | 在程序目录运行 `npm run up -- --port 8768`，使用新窗口打印的登录链接。 |
| 扩展一直显示 Disconnected | 确认窗口 B 还在运行，选的是 Streamable HTTP，地址以 `/mcp` 结尾。若找不到配置文件，先点「一键写入配置文件」，再重新复制 2B。 |
| 连上了，但没有读取工具 | 检查 Studio 选中的是哪个项目，确认服务运行中。重新导出配置，重启窗口 B 的代理，在扩展里断开再连接。 |
| 有工具，但 Gemini 说无法读取本机文件 | 新对话里重新附上 **MCP Instructions**，检查 `read_file` 已勾选。用 DevMode 时检查是否用 `@` 选中了练习项目。 |
| 回答还是旧时间 | 核对编辑的是桌面副本、文件名没有变成 `note.txt.txt`，并确认第二次真的执行了读取。极致只读关闭 Studio 审计，请看工具卡片。 |
| Gemini DevMode 提示 `Verify the URL and try again` | 核对完整项目地址、OAuth 模式和「快速接入」里的 Relay 连接状态。如果尚未跳到授权页，先不要输入密码。可先用第 3 至 5 步的扩展方式试读。 |

[用两个文件复现视频中的刷新间隔问题](architecture.zh-CN.md#复现演示视频) · [Studio 更多设置](14-快速上手与本地配置中心.md) · [安全说明](../SECURITY.md)
