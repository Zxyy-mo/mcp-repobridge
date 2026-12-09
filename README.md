# MCP RepoBridge

> A guarded MCP bridge for repository context, Docker-sandboxed commands,
> document Skills, trusted local MCP servers, and optional Codex handoff.

[简体中文](README.zh-CN.md)

MCP RepoBridge lets ChatGPT and other MCP clients inspect a project workspace
without giving them a host shell.

It exposes repository tools with read-only access by default, routes command execution
through a fixed Docker sandbox backed by a filtered disposable workspace, and
can optionally hand implementation work off to a local Codex worker. It is
intentionally smaller than a general agent
framework: it is the bridge between an LLM interface and a repository, not a
replacement for your development environment.

## Why This Exists

This project came from a pragmatic workflow:

- ChatGPT's web UI is good for interactive reading, questioning, and planning.
- Codex is better suited for longer implementation work.
- Their usage limits and working modes are separate enough that it is useful to
  let ChatGPT inspect a repository without spending Codex work on every small
  question.
- Exposing a normal local shell to a remote LLM is too much trust.

MCP RepoBridge sits in the middle. ChatGPT can read and search the project via
MCP, run bounded checks inside Docker, and, when explicitly enabled, queue tasks
for Codex to handle separately.

```text
ChatGPT / MCP client
        |
        | HTTPS + bearer token
        v
MCP RepoBridge
        |
        |-- read-only host workspace file tools
        |
        |-- filtered disposable copy -> Docker sandbox execution
        |
        |-- optional document Skills / trusted host MCP gateway
        |
        |-- optional Codex task queue
```

The result is a small, auditable MCP server for people who want the convenience
of "connect MCP and start working" without handing an LLM direct access to the
host machine.

## What It Provides

Default MCP tools:

```text
read_file
read_files
list_directory
grep_files
find_files
project_task_list
project_task_run
exec_container
sandbox_status
sandbox_start
sandbox_stop
sandbox_task_status
sandbox_task_tail
sandbox_task_cancel
workspace_bootstrap
workspace_info
audit_log_tail
```

Optional Codex handoff tools:

```text
codex_task_create
codex_task_list
codex_task_status
codex_task_tail
codex_task_cancel
```

Optional extension tools:

```text
extension_discover
skill_read
mcp_call              # only when trusted host MCP execution is enabled
```

What it deliberately does not provide:

```text
run_shell
host_exec
write_file
edit_file
arbitrary_docker
```

## Security Model

MCP RepoBridge assumes the MCP client and the model may make unsafe requests.
The runtime enforces boundaries in code rather than relying on prompts.

Key defaults:

- host shell execution is not exposed
- workspace edits are available through the opt-in direct edit mode
- file access is restricted to a configured workspace root
- path traversal and symlink escapes are rejected
- secret-like paths such as `.env`, `.ssh`, `.aws`, `.gcloud`, and `.secure-mcp`
  are blocked by default
- command execution uses isolated Docker task containers
- commands receive a filtered, disposable workspace copy. Direct edit mode can
  publish selected outputs on request
- the model cannot choose Docker flags, container name, image, or mounts
- the default sandbox has `--network none`
- the default sandbox does not mount host HOME, SSH keys, cloud credentials, or
  the Docker socket
- command policy rejects common network, Docker, privilege escalation, and
  destructive commands
- HTTP transport enforces Origin and Host allowlists
- HTTP MCP sessions have a configured cap and idle TTL
- Codex worker child processes receive an allowlisted, secret-filtered
  environment
- extension support and host MCP execution are separate, disabled-by-default
  gates
- Skills are treated as untrusted Markdown instructions and are never executed
- host MCP commands, arguments, working directory, environment mappings, and
  tool allowlists come only from trusted local configuration
- an MCP call must use a short-lived discovery ID and matching schema revision
- host MCP child-process concurrency is capped and wildcard tool access is rejected
- every tool call is audited
- every tool result uses a stable status/data/error/next-action envelope

Docker is risk reduction, not perfect isolation. Read [SECURITY.md](SECURITY.md)
and [docs/06-threat-model.md](docs/06-threat-model.md) before exposing the
runtime through a public tunnel.

## Quick Start

Use a patched Node.js 22 (22.18 or later), 24, or 26 release. See the
[dependency update and verification guide](docs/15-dependency-governance.md)
for supported installs and audit commands.

### Option 1: Local Setup Studio UI (Recommended for First-Time Setup)

Launch the strictly loopback-only (`127.0.0.1:8766`) Local Setup Studio to inspect a repository, pick a web-client preset (Gemini Web / AI Studio via independent third-party `MCP-SuperAssistant`, Gemini DevMode, or ChatGPT Remote MCP), choose a safety mode, export client configs, and monitor audit logs:

```bash
# One-click launch (checks Node version, installs missing deps, builds backend + Studio if needed, then starts Studio)
npm run up

# Pass Studio options after npm's -- separator
npm run up -- --port 8768 --no-open
```

- **Windows**: double-click `start.cmd` or run `.\start.ps1`
- **macOS / Linux**: run `./start.sh`
- **Optional Cloudflare Worker Relay one-click deploy** (for Gemini DevMode / stable multi-project URLs): run `npm run relay:deploy` (see [docs/13-worker-relay.md](docs/13-worker-relay.md))
- For a manual launch, install dependencies in both the root and Studio with `npm ci && npm ci --prefix studio`. Then run `npm run build:all && npm run ui`.

For a step-by-step Chinese walkthrough from scratch, see [docs/14-快速上手与本地配置中心.md](docs/14-快速上手与本地配置中心.md).

### Option 2: CLI

Install and build:

```bash
npm ci
npm test
npm run build
```

Build the default sandbox image:

```bash
docker build -f docker/Dockerfile.sandbox -t secure-mcp-sandbox:latest docker
```

Start the bridge for a project:

```bash
npm run --silent bridge -- start \
  --project-root /absolute/path/to/project \
  --tunnel none
```

Stop it:

```bash
npm run --silent bridge -- stop \
  --project-root /absolute/path/to/project
```

The bridge writes generated state under:

```text
<project-root>/.secure-mcp/
```

The workspace state directory is ignored by Git and blocked by the file tools.
The optional Codex task queue lives in private project service state outside the workspace.

## ChatGPT Setup

For ChatGPT or another remote MCP client, start the HTTP runtime with a tunnel.

Cloudflare Quick Tunnel:

```bash
npm run --silent bridge -- start \
  --project-root /absolute/path/to/project \
  --tunnel cloudflare
```

Managed tunnel or reverse proxy:

```bash
npm run --silent bridge -- start \
  --project-root /absolute/path/to/project \
  --tunnel external \
  --public-base-url https://mcp.example.com
```

Worker relay (stable URL across restarts, multiple projects behind one
Cloudflare Worker):

```bash
export RELAY_ADMIN_TOKEN=<value set with "wrangler secret put" in relay/>
npm run --silent bridge -- start \
  --project-root /absolute/path/to/project \
  --tunnel worker-relay \
  --relay-base-url https://your-relay.workers.dev
```

See [docs/13-worker-relay.md](docs/13-worker-relay.md) for deploying `relay/`
and the full design.

The command prints:

```text
publicMcpUrl
token
```

In ChatGPT, configure:

```text
URL: publicMcpUrl
Authentication: Access token / API key
Header scheme: Bearer
Token: token value only
```

Do not put `Bearer ` into the token field if the UI already has a Bearer/header
scheme option. The HTTP header must end up as:

```text
Authorization: Bearer <token>
```

For a Linux server deployment flow, see
[docs/11-linux-server-tunnel.md](docs/11-linux-server-tunnel.md).

## Docker Sandbox

The default sandbox image is intentionally small. It is based on Node and
includes:

```text
node
npm
bash
git
ripgrep
ca-certificates
util-linux
```

It does not try to be a full polyglot development image. If a project needs
Python, Go, Rust, or another toolchain, build a trusted image and select it from
local configuration:

```json
{
  "sandbox": {
    "image": "secure-mcp-sandbox:latest"
  }
}
```

The MCP client must not be allowed to choose image names, Docker flags, mount
paths, network mode, or container names.

Commands that finish within the configured yield window return inline. Longer
commands become durable `sandbox_task_*` jobs with incremental log reads and
cooperative cancellation. `project_task_list` discovers conventional project
tasks without exposing package-script bodies, and `project_task_run` resolves
the selected task server-side before applying the normal command policy.

## Optional Skills and Local MCP Servers

The extension gateway is disabled by default. It adds a low-round-trip flow
similar to local MCP/Skill aggregators while preserving two separate trust
levels:

- document Skills scan configured directories and return bounded `SKILL.md`
  content; no Skill script or runtime is executed
- local MCP servers start an exact stdio command from trusted configuration on
  the host, discover its allowlisted tools, then proxy a revision-bound call

Copy [examples/extensions.example.json](examples/extensions.example.json), edit
the absolute paths and allowlists, then start with:

```bash
npm run --silent bridge -- start \
  --project-root /absolute/path/to/project \
  --tunnel none \
  --extensions-config /absolute/path/to/extensions.json
```

The example enables document Skills but keeps `hostMcpEnabled` false. Change it
to true only after reviewing every configured executable, argument, tool
allowlist, and environment mapping.

The client workflow is:

```text
extension_discover(kind=skill) -> extension_discover(name=...) -> skill_read(revision=...)
extension_discover(kind=mcp)   -> extension_discover(name=...) -> mcp_call(discoveryId, revision, tool, arguments)
```

The model cannot pass a process command, arguments, cwd, or environment through
any MCP tool. Environment values are copied only by locally configured variable
name mappings, and audit records store argument names rather than values.
Upstream tool metadata and results are explicitly labeled as untrusted content.

Important: an enabled local MCP server is trusted native host code. It runs with
the OS privileges of RepoBridge and is outside the Docker sandbox. Tool
allowlists and environment filtering reduce exposure to the model; they do not
sandbox a malicious MCP executable.

## Optional Codex Handoff

Codex handoff is disabled by default.

When enabled, ChatGPT can queue structured tasks through MCP. A separate local
or server-side worker claims the tasks and runs Codex in the workspace.

Start the bridge with handoff tools:

```bash
npm run --silent bridge -- start \
  --project-root /absolute/path/to/project \
  --tunnel none \
  --codex-handoff true
```

Run the worker in another terminal using the runtime configuration path printed by the bridge.

```bash
npm run --silent codex-worker -- \
  --config /path/printed/by/bridge/runtime.config.json
```

Default worker command:

```text
codex exec -c 'approval_policy="never"' --sandbox workspace-write --json -
```

Use this only when you explicitly want Codex to modify the workspace. The MCP
request itself only creates or inspects task records. The worker child process
does not inherit the full host environment; only configured safe keys/prefixes
are passed through, and secret-like variable names are stripped.

Task creation supports idempotency keys and captures the relevant-file/Git
baseline. The worker publishes a heartbeat, refuses stale relevant-file context
by default, supports running-task cancellation, and records changed files,
pre-existing changes, and a diff summary in the final result.

## Configuration

Start from:

```text
examples/config.example.json
examples/extensions.example.json
```

Important defaults:

- HTTP server binds to `127.0.0.1`
- sandbox network is `none`
- the host workspace is not mounted into the final sandbox; a filtered,
  disposable copy is writable so builds can create temporary outputs
- root filesystem is read-only
- Linux capabilities are dropped
- `no-new-privileges` is enabled
- memory, CPU, PID, timeout, and output limits are configured
- audit logging is enabled

For a low-round-trip client flow, call `workspace_bootstrap` first. File list
and search tools return opaque cursors, `read_files` applies aggregate budgets,
and every result includes a structured `nextAction` when continuation or setup
is needed.

## Development

```bash
npm ci
npm run lint
npm test
npm run build
```

Optional Docker e2e:

```bash
npm run test:e2e
```

This requires Docker and runs only the gated Docker sandbox e2e suite. Normal
`npm test` keeps that suite skipped.

Useful docs:

- [docs/03-architecture.md](docs/03-architecture.md)
- [docs/04-acceptance.md](docs/04-acceptance.md)
- [docs/05-review-checklist.md](docs/05-review-checklist.md)
- [docs/06-threat-model.md](docs/06-threat-model.md)
- [docs/10-codex-handoff.md](docs/10-codex-handoff.md)
- [Local agent handoff over ACP (feasibility study)](docs/16-local-agent-handoff-acp.md)
- [Studio-managed agent worker: setup and Gemini acceptance](docs/17-studio-agent-worker.md)
- [docs/11-linux-server-tunnel.md](docs/11-linux-server-tunnel.md)
- [docs/13-worker-relay.md](docs/13-worker-relay.md)
- [README.zh-CN.md](README.zh-CN.md)
- [docs/12-中文使用指南.md](docs/12-中文使用指南.md)
- [docs/14-快速上手与本地配置中心.md](docs/14-快速上手与本地配置中心.md)

## Status

MCP RepoBridge is an early `0.1.x` project. The core runtime, HTTP transport,
Docker sandbox lifecycle, document Skill/trusted host MCP gateway, bridge
adapter, and optional Codex handoff flow are in place.

The project is useful today, but interfaces and deployment guidance may evolve
as it is tested against more real repositories and MCP clients.

## License

Apache-2.0. See [LICENSE](LICENSE).

## Direct workspace editing

Select **工作区直改（云端模型）** in Studio, verify the writable directory and save.
The selected project's authorized MCP clients can create, edit, move and delete
files without a local agent. The local Bridge applies each batch using file
versions from `read_file`. Studio shows recent changes and offers conflict-aware
undo. Switching to a read-only profile ends remote write access.

Run validation in Docker against a fresh snapshot. To save formatter or generator
output, pass `persistPaths` and an `operationId` to `exec_container` (or
`project_task_run` in the full tool profile). Only selected outputs from a
successful command are eligible for writeback. Read the task result for the
snapshot ID and writeback outcome, including when a command returns a task ID
before completion.

This profile requires Python 3 on macOS or Linux and a writable project outside
the running RepoBridge installation. The editable workspace, runtime config and
service state must have separate trust boundaries. For a manually maintained
runtime config stored outside the project, use `"safetyMode": "workspace-direct-edit"`.
