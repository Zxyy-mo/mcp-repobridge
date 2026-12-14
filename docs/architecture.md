# RepoSpace architecture

[Back to the README](../README.md) · [简体中文](architecture.zh-CN.md) · [Editable diagram](assets/architecture-en.excalidraw)

RepoSpace runs one MCP server per project. When a client calls a tool, the server checks the permissions you set for that project and limits file reads to the selected directory.

![An optional Cloudflare Relay and local MCP clients reach a per-project server. Local Studio controls its settings. File reads, Docker, direct edits, extensions and agent tasks follow separate paths.](assets/architecture-en.svg)

## Follow a file request

1. **Connect.** A local client can use stdio or loopback HTTP. In the [Worker Relay](13-worker-relay.md) route above, the local runner opens an outbound WebSocket to Cloudflare. The Worker routes HTTPS requests by connector ID. Its Durable Object forwards each request over that connection to the runner, which calls the project's local `/mcp` endpoint. Quick Tunnel and an external reverse proxy are alternative HTTP routes.
2. **Check access.** The [server](../src/server/mcpServer.ts) exposes tools according to the project configuration. A client can use `grep_files` to locate a symbol and `read_file` to inspect a matching file. The [path checks](../src/policy/pathPolicy.ts) restrict reads to the workspace and block sensitive names such as `.env` by default.
3. **Return the result.** The [file reader](../src/tools/readFile.ts) reads saved bytes from disk, including uncommitted changes. The result goes back to the client through the selected route. A cloud client can receive source code. Files outside the deny list can still contain secrets.

**Local Studio** listens on loopback, by default at `127.0.0.1:8766`. Use it to configure projects, inspect available logs and review agent permission requests. Only the project MCP endpoint belongs on a tunnel. [Strict Read-Only disables audit logging](../src/config/config.ts).

## What changes when you enable more tools?

| Capability | Where the work happens |
| --- | --- |
| Docker checks | `exec_container` runs on a filtered, disposable copy with networking off by default. The original workspace is outside the container. |
| Direct edits | `workspace_edit` changes real files. Existing-file edits use a version hash. In this mode, explicit `persistPaths` can also write selected sandbox outputs back to the workspace. |
| Agent handoff | `agent_task_create` queues a task for a [local worker](17-studio-agent-worker.md). The worker talks to the selected agent over ACP. The agent's own permissions and Studio settings affect which actions prompt for approval. |
| Extensions | `skill_read` returns documentation as text. A separately enabled `mcp_call` can invoke an allowlisted tool in a trusted local process outside Docker. |

These paths depend on the selected mode. Direct editing disables agent handoff and the trusted host MCP gateway. Review the [security notes](../SECURITY.md) before enabling either native processes or remote access.

## Reproduce the demo

### Gemini on the web

The [58-second recording](assets/gemini-devmode.mp4) and the [version with setup](assets/gemini-devmode-full.mp4) use a separate demo project. To reproduce the mismatch, create a directory with these two files.

**`index.html`**

```html
<button>Refresh every 2 seconds</button>
<output id="time"></output>
<script src="src/polling.js"></script>
```

**`src/polling.js`**

```js
setInterval(() => {
  document.getElementById("time").textContent = new Date().toISOString()
}, 2000)
```

1. In Studio, select this directory, Gemini DevMode and **Strict Read-Only**. Configure your [Worker Relay](13-worker-relay.md) and OAuth, start the project and paste the full MCP URL from Quick Connect into Gemini. The video uses a sample URL. Enter a client ID and secret only if you preregistered a client.
2. Complete authorization locally. Change `2000` to `3700`, save the file and leave the button label untouched. Open or reload `index.html` in your browser.
3. In Gemini, type `@`, choose the project and ask the following question.

> Read `index.html` and `src/polling.js`. Does the refresh interval on the button match the timer? Quote both lines and leave the files unchanged.

The label says **2 seconds** and the timer uses **3.7 seconds**. Check two consecutive timestamps on the page. The recording shows Gemini's tool events. Strict Read-Only disables Studio audit logs.

### Studio and Codex CLI walkthrough

Use a disposable copy of the v0.4.0 source. In [StudioDashboard.tsx](../studio/src/pages/StudioDashboard.tsx#L406-L412), change the audit polling interval from `2000` to `3700` and save. Leave the [button label](../studio/src/components/AuditTab.tsx#L309-L313) at `2s`. No commit or rebuild is needed to inspect the files.

Connect the copy in **Read-Only + Docker Sandbox** with logging enabled. Try this prompt in your connected client.

> Does the audit tab still refresh every two seconds? Search for `liveAuditPolling` and `实时 · 2s`. Compare the timer with the button label, cite both source lines and leave the files unchanged.

The answer should point to **3.7 seconds** in the timer and **2 seconds** on the button. You can also try the prompt in Strict Read-Only if you only want to see the answer. For the separate denial test, use an empty or synthetic `.env` in the disposable copy only.

The [1-minute walkthrough](assets/walkthrough.mp4) records Studio, Vim and a terminal with wait times shortened. Studio v0.4.0 still displays the original MCP RepoBridge name. Choose the generic Streamable HTTP preset and loopback only (`127.0.0.1`). Configure your local client with the project MCP URL and token, then enable live polling in the audit tab.

The recording uses a demo script, `ask.mjs`, to run Codex CLI from a separate directory, add search hints and display tool calls and the answer. You can enter the prompt above directly in your connected client. Codex made two `grep_files` calls. A separate local client attempted the blocked `.env` read.

The [40-second replay](assets/demo.mp4) shows a separate local MCP search, two file reads, Gemini 4 Neon’s answer based on those excerpts and a Studio audit screenshot. Neither demo ran Docker commands.

[Edit the README illustration](assets/repospace-en.excalidraw) · [Runtime implementation notes](03-architecture.md) · [Threat model](06-threat-model.md)
