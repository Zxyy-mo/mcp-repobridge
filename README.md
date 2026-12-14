# RepoSpace · MCP server for local code search

**English** · [简体中文](README.zh-CN.md)

**Ask Gemini about code you just saved, before you commit.** RepoSpace runs a [Model Context Protocol (MCP) server](docs/architecture.md) on your machine. It lets AI clients search a local repository and read files on demand, including uncommitted changes.

Choose which folders to share in Studio. Each project starts read-only, with no general-purpose host shell. You can enable an offline Docker sandbox for tests.

**[First time here? Follow the illustrated beginner guide (简体中文)](docs/getting-started.zh-CN.md)**

[Quick start](#quick-start) · [Gemini demo 0:58](docs/assets/gemini-devmode.mp4) · [Setup and demo 1:41](docs/assets/gemini-devmode-full.mp4) · [Architecture](#architecture)

![A web AI asks where the app starts. RepoSpace checks access locally, returns allowed code and blocks .env.](docs/assets/repospace-en.svg)

## Can Gemini spot an uncommitted change?

The button says the page refreshes every **2 seconds**. A local edit changed the timer to **3.7 seconds**. Gemini spots the mismatch in one `read_files` call. Two timestamps on the page confirm the answer.

[![Gemini reads the uncommitted change and compares the 2-second label with the 3.7-second timer. Click to watch the 58-second recording.](docs/assets/gemini-devmode.gif)](docs/assets/gemini-devmode.mp4)

Click the preview for the narrated video (Mandarin AI voice, English and Chinese captions), or [try it with two files](docs/architecture.md#reproduce-the-demo).

## Quick start

Clone or download this repository. With Node.js 22.18+ (22.x), 24 or 26 and npm installed, run the following command from the RepoSpace root.

```bash
npm run up
```

The first launch installs missing dependencies and builds the project. Open the one-time sign-in link in your terminal to access Studio, which runs locally at `http://127.0.0.1:8766` by default.

1. Click **Add Project** (添加映射项目) and select the local directory you want the AI to read.
2. Choose a client and connection below. Start with **Strict Read-Only** (极致只读). You can try it without Docker.
3. Start the project and follow **Quick Connect** (快速接入). Configure the client with the project's MCP URL and authentication details. Keep the Studio sign-in link private.

### Connect Gemini, ChatGPT or a local MCP client

| If you use | Choose in Studio |
| --- | --- |
| A local MCP client | Use the generic Streamable HTTP preset with loopback only (`127.0.0.1`). Give your client the project URL and token. |
| Gemini on the web, as in the video | With DevMode enabled on your account, choose **Gemini DevMode / Connected Apps** and use a [self-hosted Worker Relay](docs/13-worker-relay.md#deploying-the-worker) with OAuth. |
| Gemini or Google AI Studio with a local-only endpoint | Choose **Gemini Web / AI Studio** and follow the [illustrated setup guide](docs/getting-started.zh-CN.md) to install the third-party MCP-SuperAssistant extension and local proxy. |
| ChatGPT or another client with remote MCP support | Choose **ChatGPT / generic Streamable HTTP MCP**. Use a relay, Quick Tunnel or reverse proxy. Check that your account supports remote MCP and the endpoint's authentication method. |

In Gemini DevMode, type `@` and choose the project. If you use the extension, connect in its sidebar. Try this question in any connected client.

> Where does this app start? Find the entry point and the first function it calls. Include file paths and line numbers.

<details>
<summary>Other launch options, CLI commands and relay deployment</summary>

On macOS or Linux, run `sh start.sh`. On Windows, double-click `start.cmd` or run `.\start.ps1`. To change the Studio port and skip opening a browser, run `npm run up -- --port 8768 --no-open`.

For a stable public project URL, follow the [Worker Relay guide](docs/13-worker-relay.md) and run `npm run relay:deploy`. The local runner connects outbound to the Worker, so you need no inbound port on your machine. Quick Tunnel requires `cloudflared`. See also [Linux deployment](docs/11-linux-server-tunnel.md).

To manage a project with the CLI, run `npm ci && npm run build` in the repository root, then replace the sample path with your project directory. The four values for `--safety-mode`, in table order, are `read-only-strict`, `read-only-sandbox`, `sandbox-plus-handoff` and `workspace-direct-edit`.

```bash
npm run --silent bridge -- start --project-root /path/to/project --safety-mode read-only-strict --tunnel none
npm run --silent bridge -- status --project-root /path/to/project
npm run --silent bridge -- stop --project-root /path/to/project
```

</details>

## Choose project permissions

| Mode | Use it to | What happens on your machine |
| --- | --- | --- |
| **Strict Read-Only** | Explore code, trace bugs and explain behavior | Allows bounded reads, searches and status checks. Disables commands, agent handoff, the host MCP gateway and audit logging. |
| **Read-Only + Docker Sandbox** | Inspect audit logs or run tests on a copy | Redacted audit logging is on by default. Commands run on a [filtered, offline copy](docs/03-architecture.md#sandbox-layer) and cannot write back to the project. Only commands require Docker. |
| **Sandbox + Local Agent Handoff** | Delegate implementation to a local agent | The agent can change files. Its own permissions and [Studio settings](docs/17-studio-agent-worker.md) determine when you see an approval prompt. |
| **Direct Workspace Edit** | Let an authorized client edit files directly | Writes to your project **without per-edit confirmation**. Supports version checks and undo. Requires Python 3 on macOS or Linux. |

The [Gemini recording](docs/assets/gemini-devmode.mp4) uses Strict Read-Only. The [Studio and Codex CLI walkthrough](docs/assets/walkthrough.mp4) shows audit logs in the second mode. Neither recording runs Docker commands.

<details>
<summary>Local agents, Skills and the host MCP gateway</summary>

- **Agent handoff** uses ACP to connect to a local worker. `agy` supports ACP directly. Claude Code requires `claude-agent-acp` and Codex requires `codex-acp`. [Adapter setup](docs/17-studio-agent-worker.md#set-up-a-project) · [Codex queue](docs/10-codex-handoff.md)
- **Document Skills** return a bounded amount of `SKILL.md` text. They never execute scripts.
- **The host MCP gateway** exposes only explicitly allowed tools. Their servers run directly on your machine. Review the [example configuration](examples/extensions.example.json) and [security notes](SECURITY.md) before enabling them.

</details>

## Architecture

Each project runs its own MCP server. A local client can connect directly, and a web AI can connect through a self-hosted relay. The project server on your machine checks permissions for both routes.

[![Local clients and the optional Worker Relay reach the project server. Studio manages permissions for file reads, Docker, direct edits and local agents.](docs/assets/architecture-en.svg)](docs/assets/architecture-en.svg)

[Full-size diagram](docs/assets/architecture-en.svg) · [Follow a file request](docs/architecture.md#follow-a-file-request) · [Excalidraw source](docs/assets/architecture-en.excalidraw)

## What leaves your machine?

RepoSpace reads files on demand without uploading the entire repository in advance. **Your cloud AI provider can see the code snippets, search results and tool output returned to it.** Requests and responses also pass through any relay or tunnel you choose.

File reads stay inside the project directory. RepoSpace blocks sensitive paths such as `.env`, `.ssh` and `.aws` by default. Check the selected directory for secrets in ordinary source files, too. Studio listens on loopback only. Keep it out of public tunnels. [Security](SECURITY.md) · [Threat model](docs/06-threat-model.md)

## Further reading

[Architecture](docs/architecture.md) · [User guide in Chinese](docs/12-中文使用指南.md) · [40-second replay](docs/assets/demo.mp4) · [Build and test](docs/15-dependency-governance.md) · [Third-party projects](SOURCES.md) · [Apache-2.0 license](LICENSE)

RepoSpace was formerly **MCP RepoBridge**. You may still see that name in Studio. The package name `mcp-repobridge` and state directories `~/.mcp-repobridge/` and `~/.local/state/mcp-repobridge/` remain unchanged for compatibility.
