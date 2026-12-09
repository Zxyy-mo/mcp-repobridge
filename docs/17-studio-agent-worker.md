# Studio-managed agent worker

Web Gemini speaks MCP to the project bridge. The bridge queues tasks; a separate local worker owns each agent's ACP stdio connection. Studio is for local configuration and approvals, not an endpoint to publish.

## Set up a project

1. Build the host and Studio (`npm run build`, `npm run build:studio`), then run `npm run studio`. Use a disposable project **outside the RepoBridge installation** for acceptance. On Windows use a fixed local NTFS drive. The private service state must not be in the project, a shared directory, or a worker-writable temporary directory. Do not relax ACL checks to use a shared path.
2. In Studio choose **Sandbox + Handoff**. In the **local Agent Worker** section enter trusted absolute paths only for agents this project may use. Paths are local configuration, never MCP input. Each adapter/CLI must be installed and authenticated using a method supported by its vendor. The worker does not import API keys or supply interactive login.

   | Provider ID | Local entry |
   | --- | --- |
   | `agy` | Antigravity CLI executable (`agy.exe` on Windows); the worker adds `acp --sandbox` and respects the user's local `~/.gemini/antigravity-cli/settings.json` permission settings (`agentMode`, `allowNonWorkspaceAccess`). |
   | `claude` | `claude-agent-acp` executable, or the absolute `dist/index.js` of `@agentclientprotocol/claude-agent-acp`. The ordinary `claude` command is not an ACP server. |
   | `codex` | `codex-acp` executable, or the absolute `dist/index.js` of `@agentclientprotocol/codex-acp`. Do not select the ordinary `codex exec` CLI. |

3. Save/start the bridge and check the worker heartbeat in Studio. The HTTP runtime starts a managed worker if at least one provider is configured. Closing the Studio tab does not stop it; stopping/restarting the project disconnects the worker. An empty provider list leaves the legacy queue unchanged. No `.cmd`, `.bat`, `npx`, registry install, or host shell is used for ACP launch.
4. Connect Gemini using the project's existing [connection instructions](14-快速上手与本地配置中心.md). Use the authenticated project MCP endpoint (DevMode/Relay), or a locally configured SuperAssistant extension. **Do not** publish the Studio port or send an agent login/token in a prompt. After configuration changes, refresh the client's tool catalog.

## Approve a task once

Approvals live in the local Studio **Tasks & approvals** tab (任务审批). While a request is pending, the tab shows a count, every other tab shows a banner with a shortcut, and the page title starts with `(N) 待审批`. Choose **Enable desktop notifications** once to get one browser notification per new request while Studio is in the background; clicking it opens the tab. Polling covers the selected project only.

Each card shows the operation type (command, file edit, delete, network, read), provider, waiting time, the command line or proposed diff, the affected paths with an **outside workspace** warning, other tool parameters and the task's original prompt. Details come from the agent's ACP request and earlier tool updates; an agent that omits them shows only its title. The card and the task list can **cancel the task** locally (two clicks); it stops the agent but does not roll back completed writes.

**Allow once** and **Deny** apply to that request only. **Trust this task** approves the current request and subsequent one-time permission requests from that agent session, **including commands**. It is not limited to the first file or tool. Choose **Restore per-request approval** to ask again for future operations; this does not roll back an operation already approved.

Every new task starts without trust. Canceling or finishing the task discards its grant. Gemini cannot create grants.

The project-wide **Automatically allow edits to files in the workspace** switch (off by default) approves `edit` requests whose every reported path is an ordinary, non-secret file inside the workspace, outside `.git`, and not reached through a link that leaves the workspace. Commands, deletes, moves, network access and any other path still ask. The decision relies on paths the agent reports, so it is not a filesystem sandbox; review the result with `git diff`. The switch is stored in the private queue state, applies to the next request without a restart, and cannot be changed over MCP. While a request waits, `codex_task_status` returns `awaitingLocalApproval: {since, kind}` so Gemini can tell the user, without exposing the command or paths. After upgrading an existing installation, let active tasks finish or cancel them, then restart both local Studio and the project bridge/managed worker. A pending request from an older worker only offers its original one-time choices. No Cloudflare redeployment is needed.

## Six-run Gemini acceptance

Use a disposable Git project with a tracked `marker.txt`. For **each** of `agy`, `claude`, `codex`, run the following two trials. Keep the MCP task IDs and observed results; do not count a chat response alone as evidence.

1. Ask Gemini to call `agent_task_create` with the selected `providerId`, `title`, `prompt`, `relevantFiles: ["marker.txt"]` and a unique `idempotencyKey`. For example: *Append exactly `agy-ok` on its own line to marker.txt. Change no other file.* `accepted` means queued. Poll `codex_task_status`; read `codex_task_tail` using its `nextOffset`. If the agent asks for permission, inspect the request in **local Studio** and choose the scope described above. Look for `succeeded`, then independently check the file contents and `git diff`. Use a new marker for each provider.
2. Start a separate task and cancel it with `codex_task_cancel` **while it is running**, preferably while waiting for approval. Poll until `canceled`; verify no later edit appears. A task that finished before the cancel call is not a successful cancellation test. Cancellation does not undo an edit already performed.

The MCP creator's schema lists only locally enabled providers. All tasks share the existing status, list, tail and cancel tools; old `codex_task_create` tasks never run under a different provider. Progress logs contain phases, tool kinds/status, local decisions and stop reasons, not raw ACP packets or tool arguments. Agent final text and Git state are available in the task result. Dirty files may predate the task; compare with `preexistingChanges`.

## Boundaries and evidence

- The adapters run under the worker's OS account. A Windows Job Object owns the process tree for cancellation; **it is not a filesystem sandbox**. Review the provider's own sandbox, tools, plugins and network settings before granting it access. Existing provider allow rules—such as Antigravity CLI's local `~/.gemini/antigravity-cli/settings.json` with `agentMode: "accept-edits"` or `allowNonWorkspaceAccess: true`—are respected as-is and can bypass an ACP edit prompt even when Studio's auto-allow switch is off. Do not enable an untrusted adapter or use a shared remote grant.
- A missing executable, incompatible protocol, unavailable login, timeout or transport failure is not success. A lost worker heartbeat does not authorize replay: inspect partially completed work before resubmitting. Use `workspace_info` to inspect the enabled provider IDs.
- On the development Windows host the **real** `agy 1.5.14`, `claude-agent-acp 0.114.0` and `codex-acp 2.13.0` each returned ACP v1 `initialize`. This verifies protocol discovery only.
- `npm test -- test/managedHandoff.test.ts` exercises the built runtime via Studio and an authenticated HTTP MCP client: it routes all three IDs to a **fixture ACP process**, reads live progress, approves a real file write, and cancels a pending write. It requires no model account. Authenticated Gemini/real-provider edit and cancel trials remain separate manual acceptance steps.
