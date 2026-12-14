# RepoSpace 系统架构

[返回中文首页](../README.zh-CN.md) · [English](architecture.md) · [可编辑的架构图](assets/architecture-zh.excalidraw)

RepoSpace 为每个项目单独运行一个 MCP 服务。你在本机选择项目目录和权限模式，决定客户端能读哪些文件、能用哪些工具。

![本地客户端或可选的 Cloudflare 中继把请求交给项目服务。本机 Studio 管理配置，文件读取、Docker、直改、扩展和本地 Agent 各有独立的执行路径。](assets/architecture-zh.svg)

## 一次文件读取如何完成

1. **连接项目。** 本地客户端可通过 stdio 或本机 HTTP 直连。采用图中的 [Worker Relay](13-worker-relay.md) 时，本机 Runner 主动向 Cloudflare 建立出站 WebSocket 连接。Worker 根据连接器 ID 将 HTTPS 请求交给对应的 Durable Object，再通过这条连接把请求送到 Runner，由它访问项目的 `/mcp`。也可以另选 Quick Tunnel 或自管反向代理。
2. **检查权限。** [项目服务](../src/server/mcpServer.ts) 按配置开放工具。客户端可以先用 `grep_files` 搜索，再用 `read_file` 读取命中的文件。[路径检查](../src/policy/pathPolicy.ts) 将读取范围限制在工作区内，默认拦截 `.env` 等敏感路径。
3. **返回结果。** [文件读取工具](../src/tools/readFile.ts) 直接读取磁盘中已保存的内容，包括尚未提交的改动。结果会沿原路径返回客户端。使用云端 AI 时，服务方能收到相应的代码片段。普通源码文件里也可能包含敏感信息。

**本机 Studio** 默认监听 `127.0.0.1:8766`，用于配置项目、查看已启用的审计记录、处理 Agent 发出的权限请求。隧道只应连接项目 MCP 服务。选择[极致只读](../src/config/config.ts)时，审计记录会关闭。

## 开启其他能力后，操作在哪里执行？

| 能力 | 实际执行位置与影响 |
| --- | --- |
| Docker 验证 | `exec_container` 在过滤后的临时副本上执行命令，默认断网。原工作区不挂入容器。 |
| 工作区直改 | `workspace_edit` 直接修改本机文件。修改已有文件时会校验版本哈希。此模式还可通过 `persistPaths` 明确指定要从沙箱写回的产物。 |
| 本地 Agent | `agent_task_create` 将任务放入队列，[本机 Worker](17-studio-agent-worker.md) 通过 ACP 连接选定的 Agent。是否出现审批提示取决于 Agent 自身的权限规则和 Studio 设置。 |
| 扩展 | `skill_read` 只返回文档内容。单独启用的 `mcp_call` 可调用白名单内的受信工具，对应的本机进程在 Docker 之外运行。 |

具体可用路径由项目模式决定。工作区直改模式会关闭 Agent 交接和受信本机 MCP 网关。开放远程接入或启用本机进程前，请先阅读[安全说明](../SECURITY.md)。

## 复现演示视频

### Gemini 网页实录

[58 秒实录](assets/gemini-devmode.mp4)和[含接入步骤的完整版](assets/gemini-devmode-full.mp4)用的是独立演示项目。要重现同样的差异，可以新建一个目录，放入下面两个文件。

**`index.html`**

```html
<button>每 2 秒刷新</button>
<output id="time"></output>
<script src="src/polling.js"></script>
```

**`src/polling.js`**

```js
setInterval(() => {
  document.getElementById("time").textContent = new Date().toISOString()
}, 2000)
```

1. 在 Studio 选择这个目录、Gemini DevMode 和**极致只读**。配置自己的 [Worker Relay](13-worker-relay.md) 和 OAuth，启动项目，将「快速接入」里的完整 MCP 地址填入 Gemini。片中使用示例地址，只有预注册客户端才需要手动填写 Client ID 和 Secret。
2. 在本机完成授权。把 `2000` 改为 `3700`，保存文件，保留按钮上的文字。用浏览器打开或重新加载 `index.html`。
3. 在 Gemini 里输入 `@` 选择项目，然后提问。

> 请读取 `index.html` 和 `src/polling.js`，比较按钮写的刷新间隔和定时器的实际设置。请引用两处代码，不要修改文件。

按钮写着 **2 秒**，计时器设为 **3.7 秒**。对比页面上两次相邻的时间戳即可验证。片中右侧是 Gemini 的工具调用记录，极致只读模式关闭了 Studio 审计。

### Studio 与 Codex CLI 实录

准备一份单独的 v0.4.0 源码副本。在 [StudioDashboard.tsx](../studio/src/pages/StudioDashboard.tsx#L406-L412) 里，把审计刷新间隔从 `2000` 改为 `3700` 并保存，保留[按钮上的 2 秒文案](../studio/src/components/AuditTab.tsx#L309-L313)。读取这些文件无需提交或重新构建。

将副本以「安全只读 + Docker 沙箱」模式接入，保持审计开启。在连接好的客户端里试试这个问题。

> 审计页写着每 2 秒刷新，现在还准吗？请搜索 `liveAuditPolling` 和 `实时 · 2s`，对照定时器和按钮文案，给出两处代码的文件名和行号，不要修改文件。

预期答案是定时器设为 **3.7 秒**，按钮仍显示 **2 秒**。如果只想验证回答，也可使用极致只读模式。若要单独验证拦截效果，仅在演示副本中放置空的或只含虚构值的 `.env`。

[1 分钟实机演示](assets/walkthrough.mp4)录制了 Studio、Vim 和终端的操作，剪短了等待时间。Studio v0.4.0 仍显示旧名称 MCP RepoBridge。选择「ChatGPT / 通用 Streamable HTTP MCP」和「仅本机 127.0.0.1」，将项目的 MCP 地址和令牌配置到本地客户端，然后在「安全审计」里开启「实时轮询」。

片中的 `ask.mjs` 是录屏用的脚本，负责从另一个目录调用 Codex CLI、附上搜索提示并显示工具调用和回答。你可以直接在已连接的客户端中输入上面的问题。Codex 实际调用了两次 `grep_files`。片尾被拦截的 `.env` 读取来自单独的本地测试客户端。

[40 秒原理回放](assets/demo.mp4)展示了另一次本地 MCP 搜索、两次文件读取、Gemini 4 Neon 根据返回片段给出的回答和 Studio 审计截图。两段演示都没有执行 Docker 命令。

[编辑首页图](assets/repospace-zh.excalidraw) · [运行时实现说明](03-architecture.md) · [威胁模型](06-threat-model.md)
