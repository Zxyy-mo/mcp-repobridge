# RepoSpace · 本地代码搜索 MCP 服务器

[English](README.md) · **简体中文**

**代码刚保存，还没提交就能问网页版 Gemini。** RepoSpace 在你的电脑上运行 [MCP 服务器](docs/architecture.zh-CN.md)，让 AI 按需搜索本地代码仓库、读取项目文件，包括尚未提交的改动。

在 Studio 里选择要共享的目录。每个项目默认只读，无需开放通用的宿主机 Shell。需要跑测试时，可以启用断网的 Docker 沙箱。

**[第一次用？跟着图文教程，让 Gemini 读到你刚保存的文件](docs/getting-started.zh-CN.md)** 无需写代码、安装 Docker 或部署云服务。

[快速开始](#快速开始) · [Gemini 实录 0:58](docs/assets/gemini-devmode.mp4) · [接入与演示 1:41](docs/assets/gemini-devmode-full.mp4) · [架构图](#系统架构)

![网页 AI 询问项目入口。RepoSpace 在本机检查权限，返回允许读取的代码，拦截 .env。](docs/assets/repospace-zh.svg)

## Gemini 能发现还没提交的改动吗？

按钮写着每 **2 秒** 刷新，本地计时器刚改成了 **3.7 秒**。Gemini 调用一次 `read_files` 就找出了差异，页面上两次刷新的时间戳也验证了它的判断。

[![Gemini 读取未提交的改动，发现按钮写着 2 秒，计时器实际为 3.7 秒。点击观看 58 秒实录。](docs/assets/gemini-devmode.gif)](docs/assets/gemini-devmode.mp4)

点击动图观看配音版（中文 AI 配音，中英字幕），或[用两个文件复现这个例子](docs/architecture.zh-CN.md#复现演示视频)。

## 快速开始

需要 Node.js 22.18+（22.x）、24 或 26 和 npm。下载或克隆本仓库后，在 RepoSpace 根目录运行以下命令。

```bash
npm run up
```

首次启动会自动安装缺少的依赖并构建项目。打开终端里的一次性登录链接，进入本机 Studio（默认 `http://127.0.0.1:8766`）。

1. 点击 **添加映射项目**，选择你想让 AI 读取的本地目录。
2. 按下表选择客户端和接入方式。首次使用建议保留 **极致只读**，无需 Docker。
3. 启动项目，按 **快速接入** 页的提示配置客户端。只把项目的 MCP 地址和对应的认证信息交给客户端，Studio 登录链接仅供本机使用。

### 连接 Gemini、ChatGPT 或本地 MCP 客户端

| 你想怎么用 | 在 Studio 里怎么选 |
| --- | --- |
| 用本地 MCP 客户端读代码 | 选通用 Streamable HTTP 预设和「仅本机 127.0.0.1」，在客户端配置项目地址和令牌。 |
| 像视频一样使用 Gemini 网页版 | 账号需开通 DevMode。选「Gemini 官方 DevMode / Connected Apps」，使用[自托管 Worker Relay](docs/13-worker-relay.md#deploying-the-worker) 和 OAuth。 |
| 用 Gemini 网页版或 Google AI Studio，项目仅在本机监听 | 选「Gemini Web / AI Studio」，按[图文教程](docs/getting-started.zh-CN.md)安装第三方 MCP-SuperAssistant 扩展和本地代理。 |
| 用 ChatGPT 或其他支持远程 MCP 的客户端 | 选「ChatGPT / 通用 Streamable HTTP MCP」，配置 Relay、Quick Tunnel 或自建反向代理。请先确认账号支持远程 MCP 和对应的认证方式。 |

使用 Gemini DevMode 时，输入 `@` 选中项目。使用扩展时，在扩展侧栏连接项目。连接成功后，可以在客户端里试试这个问题。

> 这个项目从哪里启动？请找出入口文件和它最先调用的函数，附上文件路径和行号。

<details>
<summary>其他启动方式、命令行与中继部署</summary>

macOS 和 Linux 可运行 `sh start.sh`，Windows 可双击 `start.cmd` 或运行 `.\start.ps1`。要更换 Studio 端口并关闭自动打开浏览器，可运行 `npm run up -- --port 8768 --no-open`。

如需固定的公网项目地址，先按 [Worker Relay 指南](docs/13-worker-relay.md)运行 `npm run relay:deploy`。本地 Runner 主动连接 Worker，无需开放本机入站端口。临时 Quick Tunnel 需要 `cloudflared`。另见 [Linux 部署](docs/11-linux-server-tunnel.md)。

也可以用 CLI 管理项目。在仓库根目录执行 `npm ci && npm run build`，再把下方示例路径换成自己的项目目录。`--safety-mode` 的四个取值按下表顺序为 `read-only-strict`、`read-only-sandbox`、`sandbox-plus-handoff` 和 `workspace-direct-edit`。

```bash
npm run --silent bridge -- start --project-root /path/to/project --safety-mode read-only-strict --tunnel none
npm run --silent bridge -- status --project-root /path/to/project
npm run --silent bridge -- stop --project-root /path/to/project
```

</details>

## 选择项目权限

| 模式 | 适合的任务 | 对本机的影响 |
| --- | --- | --- |
| **极致只读** | 查代码、定位问题、解释实现 | 允许受限读取、搜索和状态查询。关闭命令执行、Agent 交接、本机 MCP 网关和审计日志。 |
| **安全只读 + Docker 沙箱** | 查看审计记录，或在副本里跑测试 | 默认开启脱敏审计。命令在[断网的临时副本](docs/03-architecture.md#sandbox-layer)里运行，不能写回原项目。仅执行命令时需要 Docker。 |
| **只读沙箱 + 本地 Agent Handoff** | 把实现任务交给本机 Agent | 本地 Agent 可以修改文件。是否弹出审批取决于 [Studio 设置](docs/17-studio-agent-worker.md)和 Agent 自身的权限规则。 |
| **工作区直改** | 让已授权的客户端直接编辑项目 | 改动直接写入本机，**无需逐次确认**。支持版本校验和撤销，需 macOS 或 Linux 及 Python 3。 |

[Gemini 实录](docs/assets/gemini-devmode.mp4)用的是极致只读。[Studio 与 Codex CLI 实录](docs/assets/walkthrough.mp4)演示了第二种模式下的审计记录。两段实录都没有执行 Docker 命令。

<details>
<summary>本地 Agent、Skills 与本机 MCP 网关</summary>

- **Agent 交接**通过 ACP 连接本机 Worker。`agy` 原生支持 ACP，Claude Code 和 Codex 分别需要 `claude-agent-acp` 和 `codex-acp`。[适配器配置](docs/17-studio-agent-worker.md#set-up-a-project) · [Codex 队列](docs/10-codex-handoff.md)
- **文档型 Skills** 只返回限量的 `SKILL.md` 文本，不执行脚本。
- **本机 MCP 网关**只开放配置中明确允许的工具。服务进程直接运行在宿主机上，使用前请核对[扩展示例](examples/extensions.example.json)和[安全说明](SECURITY.md)。

</details>

## 系统架构

每个项目都有独立的 MCP 服务。本地客户端可以直连，网页 AI 可以通过自托管的中继接入。两条路径都由本机的项目服务检查权限。

[![本地客户端和可选的 Worker Relay 将请求交给项目服务。Studio 管理项目权限，文件读取、Docker 沙箱、工作区直改和本地 Agent 各有独立的执行路径。](docs/assets/architecture-zh.svg)](docs/assets/architecture-zh.svg)

[查看大图](docs/assets/architecture-zh.svg) · [跟踪一次文件读取](docs/architecture.zh-CN.md#一次文件读取如何完成) · [Excalidraw 源文件](docs/assets/architecture-zh.excalidraw)

## 哪些数据会离开本机？

RepoSpace 无需预先上传整个仓库。**云端 AI 服务商能看到返回给它的代码片段、搜索结果和工具输出。** 如果使用隧道或中继，请求和响应也会经过这些服务。

文件读取受项目目录限制，默认拦截 `.env`、`.ssh`、`.aws` 等敏感路径。普通源码里仍可能有密钥，接入前请检查所选目录。Studio 仅监听本机回环地址，请勿将它接入公网隧道。[安全说明](SECURITY.md) · [威胁模型](docs/06-threat-model.md)

## 继续阅读

[系统架构](docs/architecture.zh-CN.md) · [中文使用指南](docs/12-中文使用指南.md) · [40 秒原理回放](docs/assets/demo.mp4) · [构建与测试](docs/15-dependency-governance.md) · [第三方项目](SOURCES.md) · [Apache-2.0 许可证](LICENSE)

RepoSpace 原名 **MCP RepoBridge**。为保持兼容，Studio 部分界面、包名 `mcp-repobridge` 和本地状态目录 `~/.mcp-repobridge/`、`~/.local/state/mcp-repobridge/` 沿用旧名称。
