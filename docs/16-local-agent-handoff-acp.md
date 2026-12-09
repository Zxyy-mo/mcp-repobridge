# Calling local agents from Web Gemini

This document records the pre-implementation research. For the current implementation, including native Windows support, see [Studio-managed agent worker](17-studio-agent-worker.md).

**Decision (2026-12-05, RepoBridge v0.3.0):** keep MCP between Gemini and RepoBridge, keep the private handoff queue, and add ACP v1 **inside the local worker**. Pilot Antigravity first: the installed `agy` speaks ACP without an adapter. Keep `codex exec` as the working default; add Claude and Codex ACP adapters only where their extra capabilities justify another dependency. This is a feasibility study, not a shipped feature.

```text
Web Gemini --MCP--> project bridge --enqueue--> private task store
                                                    |
                                          local worker claims task
                                                    |
                                   codex exec today | ACP over stdio (proposed)
                                                    v
                                           selected local agent
Web Gemini <--MCP status/tail-- task result, bounded progress, Git summary
```

The worker belongs on the machine that owns the project and the agent installation. A bridge on a separate Linux server does not discover software on a user's laptop. A Relay can carry the existing authenticated MCP connection; it need not carry ACP, credentials for an agent, or an inbound connection to the worker.

## What works today

- In Studio, `sandbox-plus-handoff` enables five `codex_task_*` tools. Gemini DevMode defaults to the full profile; the SuperAssistant compact profile also adds the handoff tools when enabled. Neither preset alone authorizes handoff. `read-only-strict` and `workspace-direct-edit` disable it. See [preset defaults](../src/control/bridgeController.ts), [configuration](../src/config/config.ts) and [tool exposure](../src/server/mcpServer.ts).
- `codex_task_create` returns a task ID, `workerOnline` and `nextAction`; **accepted is not executed**. On a supported host the owner starts the [local worker](10-codex-handoff.md) with the bridge's runtime config. `--once` consumes the next eligible task, not a particular task approved by ID. A heartbeat is evidence of a live worker, not of agent authentication.
- The [worker](../src/codexHandoff/worker.ts) already checks relevant-file drift, filters the environment, enforces time/output limits, and collects Git state. It writes one prompt to stdin, closes stdin, and saves the log after the child finishes. Merely changing `codexCommand` to `agy acp` cannot work: ACP needs a bidirectional connection that stays open for replies and permission requests. The existing tail API has byte offsets, but no live ACP events are written today.

## Which agents can be called?

| Local agent | Evidence on the Windows research host | Recommended route |
| --- | --- | --- |
| Google Antigravity CLI (`agy`) | `1.5.14`; `agy acp --help` identifies a stdio server. A real `initialize` returned protocol `1`, `Antigravity ACP Server`, version `1.5.14`. | First ACP pilot. Use the installed CLI, not an IDE launcher or a Gemini CLI substitute. The [vendor guide](https://antigravity.google/docs/ide/extensions/acp/) documents local sign-in, permission requests, and the fact that existing allow rules may not prompt. |
| OpenAI Codex CLI | `0.172.0`; help lists `exec` and `app-server`, not `acp`. No `codex-acp` on PATH. | Keep `codex exec` for one-shot work. For ACP, the upstream [codex-acp 2.13.0](https://github.com/agentclientprotocol/codex-acp/blob/71ac83e8f1cef0ebf2d9d4187c534c8005ac2dd2/README.md) translates to the Codex App Server. It has a bundled Codex dependency; a trusted `CODEX_PATH` can select a compatible local executable. The App Server alone is not an ACP endpoint. |
| Anthropic Claude Code | `2.1.322`; help offers `-p` and `stream-json`, not an ACP subcommand. No `claude-agent-acp` on PATH. | Use the upstream [claude-agent-acp 0.114.0](https://github.com/agentclientprotocol/claude-agent-acp/blob/a630df5ff78dca67b068cda270ace10d4e62c056/README.md), built on the Claude Agent SDK. Its standalone release includes a matching CLI. Its documented minimum for overriding `CLAUDE_CODE_EXECUTABLE` is `2.1.328`, newer than this host's CLI. Do not assume an existing subscription authorizes SDK use; see [Anthropic's authentication guidance](https://code.claude.com/docs/en/agent-sdk/quickstart). |

The adapter versions identify the published packages reviewed, not packages installed or tested here. Headless CLI invocation is cheaper to implement for a single provider, but JSON output is not a shared permission, cancellation, or progress protocol. Calling each vendor SDK directly would require maintaining three lifecycles. Exposing a host MCP command or forwarding arbitrary ACP messages to Gemini would bypass the queue and its local authorization point. None is a better default for this project.

### Reproduce the handshake without running a task

PowerShell, with the operator's trusted Antigravity CLI on PATH:

```powershell
$agent = (Get-Command agy.exe -CommandType Application).Source
$request = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}'
$request | & $agent acp --disable-telemetry | ForEach-Object {
    $r = $_ | ConvertFrom-Json
    $r.result | Select-Object protocolVersion, agentInfo
}
```

The matching reply had `id: 1`; the process exited `0` after EOF. This sent no project path, `session/new`, prompt, or authentication request. Advertised authentication methods are not evidence of an active login. No provider was asked to edit a file or make a paid model call.

**Windows is a separate feasibility gate.** On native Windows the current [private queue](../src/codexHandoff/privateState.ts) calls [secure file access](../src/utils/safeFile.ts), which implements Linux and Darwin only. Opening an existing file through that helper on this host returned `Secure file access is unavailable on this platform`. The successful `agy.exe` handshake does not make a native Windows handoff usable. Start the pilot on Linux, or use a Linux worker, agent, and project together in WSL2 on its Linux filesystem. Do not assume Windows login state or package-manager shims work in WSL. Native Windows needs equivalent private ACLs, link-safe file access, shell-free launch, and process-tree termination, not a bypass of the queue checks.

## Worker integration

1. **Select the backend locally.** The owner explicitly enables a provider for one project and starts its worker. Store the provider ID and approved executable/version in private service config outside the project. Resolve and validate a trusted absolute executable (or Node plus a pinned entry point); spawn fixed arguments with `shell: false`. Never install from the ACP registry on a task, or accept command, args, cwd, environment, MCP servers, or permission policy from the model.
2. **Keep queue ownership in one place.** Insert an execution backend at `runCodexTask`, after the existing [claim](../src/codexHandoff/taskStore.ts) and drift check. Preserve the claim ID, SQLite transition lock, idempotency, baseline, heartbeat and final Git comparison. Bind each new task to its resolved provider at enqueue; an unavailable or changed provider must not silently run another agent. Existing configurations and queued v1 records still mean legacy Codex. For opt-in projects, neutral `agent_task_*` names can use the same store and status/tail shape; do not repurpose old `codex_task_create` calls to run a different agent.
3. **One task, one child, one session.** Use the stable ACP v1 entry point in the [TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk/blob/89a878b2319725fba8542b10e37d42c08d86a824/README.md) (reviewed `2.12.1`; SDK major and wire version differ). Pin it in the root manifest and lockfile per [dependency policy](15-dependency-governance.md) if implemented. Negotiate `initialize` with empty client capabilities; reject an unsupported version. After local auth is ready, send `session/new` with the configured absolute project root and `mcpServers: []`, then `session/prompt` with the task as a text block. Do not resume the user's last interactive thread.
4. **Map the [prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn) to durable state.** Keep `running` until the prompt response, not until the first message or child exit. Persist only bounded, sanitized `session/update` summaries for the matching session as they arrive; keep byte offsets stable. Do not publish raw JSON-RPC, tool arguments, reasoning, environment, auth URLs or unfiltered stderr. `end_turn` can complete the execution; it is not proof the requested edit passed acceptance. Record the stop reason and Git evidence. Auth required, incompatible protocol, premature EOF, resource limit or an incomplete turn must not become success just because the process exits zero.
5. **Handle permissions and shutdown locally.** Do not advertise client filesystem or terminal services. Route `session/request_permission` to a local operator for a one-time decision; with no approver, deny rather than auto-allow or wait forever. On cancellation, answer pending permission requests with `cancelled`, send `session/cancel`, then enforce a deadline and terminate the owned process tree if necessary. A cancellation committed before finalization wins under the existing lock. A dead worker or expired heartbeat must not replay a possibly applied edit.

ACP is not a sandbox. An agent can use its own file, terminal, network, plugin and MCP facilities even when the client offers none. Before permitting unattended writes, verify the selected provider's actual OS/tool restrictions: the project may be writable, but the bridge config, queue, credentials and other projects must not be. Use a confined process if the provider cannot enforce that boundary; otherwise leave it disabled. Keep sign-in on the device, do not relax the worker's secret-variable filter for an adapter, and report missing credentials as local setup required. This is the handoff worker's authority, **not** `workspace_edit` or Docker snapshot writeback; cancellation stops further work, not edits already made.

**How Gemini could choose an agent (proposed, not a v0.3.0 tool).** Start with one local default. When a project enables multiple providers, advertise only their local IDs and availability in `workspace_info`. For example, `agent_task_create` could take `{"title":"Fix the date parser","prompt":"Handle empty input and add a regression test.","providerId":"agy","idempotencyKey":"date-empty-1"}`. Omit `providerId` to use the project default; reject an ID outside the local allowlist. Return the resolved ID in the receipt. An identical retry returns the original task even if the default changes; reusing the key to request a different agent is a conflict.

## Rollout and acceptance

| Stage | Gate before proceeding |
| --- | --- |
| 1. Local prototype on a supported host | Keep the old backend and defaults unchanged. Use a fake stdio agent to exercise split/malformed/oversized frames, `session/update`, permission denial, cancellation while waiting, timeout, and EOF without a prompt result. Verify through MCP status/tail that exactly one claimant finishes and no raw secrets are returned. |
| 2. Antigravity pilot | On a disposable project, explicitly start the worker and use Web Gemini to request one identifiable edit. Confirm it queues while the worker is offline, runs once after local authorization, and reports the real diff. Change a relevant file before claim and verify no agent starts. Test that provider tools cannot write outside the grant or touch private state. Stop/reconfigure the project and verify the old worker cannot take new tasks. |
| 3. Additional providers | Repeat the edit, login-failure, permission, cancellation and confinement checks per **pinned adapter/CLI pair**. Drain old workers before sharing a changed queue schema. Verify legacy Codex tools/records still work and that neither strict read-only nor direct-edit exposes handoff. Roll back by draining the pilot and reselecting legacy Codex locally. |

Only protocol discovery and the native Windows file-access gate were exercised here. Live Gemini routing, authenticated sessions, provider confinement, and end-to-end edits remain acceptance tests, not claims about v0.3.0.
