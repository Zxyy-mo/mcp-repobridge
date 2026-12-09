# Optional: Worker Relay (Stable Multi-Project Gateway)

## Problem this solves

Every other tunnel mode in this repo (`cloudflare` Quick Tunnel, `external`)
points ChatGPT at a URL that is tied to one running process. If that process
restarts on a new host, behind a new Quick Tunnel, or on a different port,
the URL changes and the ChatGPT connector configuration goes stale.

The Worker relay adds one more tunnel mode, `worker-relay`, that gives you a
**stable public URL per project** (`https://<your-worker>.workers.dev/mcp/<connectorId>`)
that never changes, even though the actual MCP RepoBridge process behind it
can move, restart, or run on a different machine entirely. It also lets one
Cloudflare Worker deployment front **multiple independent projects** at once,
each with its own connector id, each still enforcing its own separate MCP
bearer token and workspace.

This is an optional, off-by-default mode. It does not change the behavior of
`--tunnel none|external|cloudflare`, and it does not change anything about
how `src/server/mcpServer.ts` authenticates or authorizes MCP requests.

## Architecture

```text
ChatGPT (MCP client)
        |
        | HTTPS to a stable https://<worker>.workers.dev/mcp/<connectorId>
        v
Cloudflare Worker (relay/src/worker.ts)
        |
        | routes by connectorId to one Durable Object instance
        v
Durable Object "RelayConnector" (relay/src/connector.ts)
        |
        | holds one authenticated WebSocket from the local runner
        | translates each HTTP request <-> framed WebSocket messages
        v
wss:// (outbound from the runner's side; the Worker never dials in)
        |
        v
Local runner (dist/cli/relayRunner.js, src/relay/runnerClient.ts)
        |
        | plain HTTP, forwards Authorization/Origin/etc. unchanged
        v
MCP RepoBridge runtime (dist/index.js, http://127.0.0.1:<port>/mcp)
        |
        v
Docker sandbox
```

Key property: the Worker cannot dial into your machine (it has no inbound
network path to a computer behind NAT). The local runner always dials *out*
to the Worker over `wss://`, the same direction a browser tab would. The
Worker/Durable Object just holds that connection open and, when ChatGPT calls
`/mcp/<connectorId>`, forwards the request down it and streams the response
back. This is the same fundamental shape as `cloudflared`'s own tunnel, just
implemented directly for this project's specific transport instead of
running a general-purpose tunnel daemon.

## Four separate secrets (Worker-wide vs per-project)

This mode separates **Worker-wide operator credentials** (shared across all projects hosted on the same Cloudflare Worker) from **per-project / per-connector credentials** (generated and isolated per connector). Keep them mentally separate: each has a different scope, blast radius, and rotation path.

| Secret | Scope | Purpose | Where it lives | Blast radius if leaked |
|---|---|---|---|---|
| `RELAY_ADMIN_TOKEN` | **Worker-wide** (shared by all projects on this Worker) | Authorizes scripted admin API calls (`Authorization: Bearer`) from Studio / CLI during first-time pairing, secret rotation, or capability-expansion re-authorization | Set once via `wrangler secret put`. Studio / `secure_bridge.mjs` reads it from the form or shell and never writes it into runtime/runner state. Subsequent restarts of an already-paired project do not need it | Full control of every connector on this Worker, including pairing secret rotation |
| `RELAY_ADMIN_PASSWORD` | **Worker-wide** (shared by all projects on this Worker) | Authenticates **human browser prompts**: the OAuth consent screen triggered from Gemini and the Relay admin console sign-in page | Set a distinct value via `wrangler secret put`. Once set, browser flows accept **only** `RELAY_ADMIN_PASSWORD` (not `RELAY_ADMIN_TOKEN`); only legacy deployments without it fall back to `RELAY_ADMIN_TOKEN` | Ability to approve OAuth client grants or log in to the console (unless `RELAY_DISABLE_CONSOLE="true"`) |
| pairing secret | **Per-project (per connector)** | Authorizes one project's local runner to attach its outbound WebSocket to its connector | Generated automatically by the Worker on first pair and stored in that project's private `relay-state.json` | Attacker can attach as "the runner" for that one connector: they receive its MCP requests, **including the `Authorization` header**, and can answer them. Nothing else (see "What a runner is trusted with") |
| OAuth JWT / MCP bearer token | **Per-project (per connector)** | Authorizes MCP calls against one connector's `/mcp/<connectorId>` endpoint | In OAuth mode: short-lived ES256 JWT + refresh grant bound strictly to that `connectorId` and its `authGeneration` inside its Durable Object. In Bearer mode: per-project static token in `bridge-state.json` | Scoped strictly to that single project's connector; approving project A's OAuth screen never grants access to project B |

Note what the pairing secret does **not** protect: it only controls who may
attach as the runner for a connector. It never appears in, and is unrelated
to, the `Authorization: Bearer <token>` header ChatGPT sends with each MCP
call; that header is generated, validated, and rotated exactly as it is for
every other tunnel mode. The relay is a transport, not a second
authentication layer for MCP calls themselves.

### What a runner is trusted with

The runner is the far end of the transport, so it necessarily sees every
request for its connector, including the MCP bearer token ChatGPT sends, and
it decides every response. Anyone holding a connector's pairing secret can
therefore read and forge that connector's MCP traffic. Treat the pairing
secret like the MCP token itself.

What it must **not** be able to do is reach beyond its own connector, and in
particular reach the admin console, which is served from the same origin as
`/mcp/<id>`. Three rules enforce that in `relay/src/connector.ts` and
`relay/src/worker.ts`:

- The browser's `Cookie` header is never forwarded to a runner. (The MCP
  `Authorization` header is; the runtime needs it.)
- The console session cookie is scoped to `Path=/admin`, so a browser does not
  send it on `/mcp/*` requests at all.
- Whatever a runner sends back is isolated from the origin: `Set-Cookie`,
  `Clear-Site-Data`, `Content-Security-Policy`, `Strict-Transport-Security`,
  `Service-Worker-Allowed`, `Refresh` and `Content-Disposition` are dropped;
  a content type other than `application/json` or `text/event-stream` (the
  only two the MCP transport produces) is replaced with
  `application/octet-stream` plus `Content-Disposition: attachment`; and every
  proxied response carries `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: sandbox` and `Cache-Control: no-store`. A page
  that somehow rendered would get an opaque origin, with no cookies and no
  same-origin access to `/admin/*`.

Before this was in place, a runner could answer `text/html` from `/mcp/<id>`
and, when the admin's browser opened that URL, run script with the admin
session. If you host the console on a custom domain you can also route
`/mcp/*` and `/admin/*` to different hostnames for a hard origin split; that
is optional and not required by the rules above.

The connector id (e.g. `e2e-real-test` in the URL) is **not** a secret by
itself; treat it like a subdomain name, not a password. Anyone who knows a
connector id but not its pairing secret cannot attach a runner to it, and
anyone who can reach `/mcp/<connectorId>` without the real MCP bearer token
still gets rejected by the unchanged local `validateBearerToken` check.

## Deploying the Worker

The Worker lives in `relay/` as an independent npm package (its own
`package.json`/lockfile/`node_modules`, not an npm workspace of the root
project). Root local launch scripts (`npm run up`, `start.cmd`, `start.ps1`,
`start.sh`) only start the local RepoBridge runtime and Studio; to deploy or
update the Worker in one command from the repo root, use `npm run relay:deploy`:

```bash
# Guided one-click deploy (installs relay/ & relay/console/ deps, checks/runs wrangler login,
# deploys the Worker, generates or sets distinct RELAY_ADMIN_TOKEN & RELAY_ADMIN_PASSWORD,
# and optionally writes RELAY_BASE_URL + RELAY_ADMIN_TOKEN to private ~/.mcp-repobridge/studio.env)
npm run relay:deploy

# Common options (pass after npm's -- separator):
npm run relay:deploy -- --check-only                    # verify deps & Cloudflare login without deploying
npm run relay:deploy -- --proxy http://127.0.0.1:7890   # pass an HTTP(S) proxy to Wrangler
npm run relay:deploy -- --disable-console               # disable browser admin UI (keeps Studio pairing & OAuth)
npm run relay:deploy -- --no-secrets                    # code/console re-deploy only
npm run relay:deploy -- --rotate-secrets                # rotate RELAY_ADMIN_TOKEN & RELAY_ADMIN_PASSWORD
```

Or run the equivalent manual commands inside `relay/`:

```bash
cd relay
npm ci
npm ci --prefix console
npx wrangler login
npm run deploy                                # first deploy creates the Worker and prints its URL
npx wrangler secret put RELAY_ADMIN_TOKEN     # Worker-wide Bearer token for Studio / CLI pairing
npx wrangler secret put RELAY_ADMIN_PASSWORD  # distinct Worker-wide password for browser OAuth consent & console
```

On a brand-new Worker, run `npm run deploy` once before `wrangler secret put` so
the Worker exists before secrets are attached (`npm run relay:deploy` handles
this order automatically). `npm run deploy` prints your Worker's stable URL,
normally `https://mcp-repobridge-relay.<your-subdomain>.workers.dev`. That
`*.workers.dev` URL stays fixed forever (until you delete the Worker); a custom
domain is optional.

Optional hardening in `relay/wrangler.toml` under `[vars]` (or via `--public-origin` / `--disable-console` on `npm run relay:deploy`):
- `RELAY_PUBLIC_ORIGIN = "https://mcp-repobridge-relay.<your-subdomain>.workers.dev"` — pins the canonical public origin for OAuth metadata and admin checks.
- `RELAY_DISABLE_CONSOLE = "true"` — disables the browser admin console UI and cookie login while keeping the Bearer `/admin/*` API (used by Studio/CLI) and OAuth consent flow working.

Run the relay's own test suite (executes against a real local `workerd`
instance via `@cloudflare/vitest-plugin`, not a mock):

```bash
npm test    # inside relay/
```

See `relay/README.md` for the Worker package's own quick reference.

## Using it from `secure_bridge.mjs`

```bash
export RELAY_ADMIN_TOKEN=<the same value you put with wrangler secret put>

npm run --silent bridge -- start \
  --project-root /absolute/path/to/project \
  --tunnel worker-relay \
  --relay-base-url https://mcp-repobridge-relay.<your-subdomain>.workers.dev
```

This single command:

1. Provisions a connector on first run (`POST /admin/connectors/:id`), or
   reuses the one already recorded in `<project-root>/.secure-mcp/relay-state.json`
   on subsequent runs. This is the "bind an id to this project directory"
   behavior: re-running `start` in the same project keeps the same public
   URL without you doing anything.
2. Writes `relay.*` fields (connector id, relay base URL, pairing secret env
   var name) into the same `runtime.config.json` the MCP runtime itself
   reads.
3. Starts the MCP runtime, exactly like every other tunnel mode.
4. Spawns `dist/cli/relayRunner.js` (like it spawns `cloudflared` for
   `--tunnel cloudflare`), which connects out to the Worker and starts
   forwarding.
5. Prints `publicMcpUrl` as `https://.../mcp/<connectorId>` — put that and
   the printed `token` into ChatGPT exactly as documented in the main README.

Useful flags:

```text
--relay-connector-id <id>          choose a specific id instead of a random one
--relay-admin-token-env <NAME>     default RELAY_ADMIN_TOKEN
--relay-pairing-secret-env <NAME>  default SECURE_MCP_RELAY_PAIRING_SECRET
--relay-local-mcp-url <url>        only if the runner runs on a different host than the runtime
--relay-label <text>               human label stored with the connector, shown by status
```

`status`, `stop`, and `rotate` all work the same way they do for other tunnel
modes:

```bash
npm run --silent bridge -- status --project-root /absolute/path/to/project
npm run --silent bridge -- stop   --project-root /absolute/path/to/project
npm run --silent bridge -- rotate --project-root /absolute/path/to/project
```

`rotate` for `worker-relay` rotates **both** the MCP bearer token and the
pairing secret, calling the Worker's rotate endpoint so the old pairing
secret stops working immediately. The public URL (connector id) does not
change on rotate.

Running the runner on a different machine than the runtime is possible but
not the default: point `--relay-local-mcp-url` at a network address that can
reach the runtime (for example a LAN/VPN address), and run
`node dist/cli/relayRunner.js --config <runtime.config.json>` there by hand
instead of relying on `secure_bridge.mjs start` to spawn it locally.

## Wire protocol (for maintainers)

`src/relay/protocol.ts` and `relay/src/protocol.ts` are byte-for-byte
identical (enforced by `test/relayProtocolSync.test.ts`) because the Worker
package and the Node package do not share a build. They define the JSON
frames sent over the single WebSocket between the Durable Object and the
runner:

```text
runner -> relay:  hello, response-head, response-chunk, response-end, response-error
relay -> runner:  hello-ack, request-start, cancel
plain text:       "mcp-repobridge:ping" from the runner, answered
                  "mcp-repobridge:pong" by the runtime itself (see Keepalive)
```

Design choices, and why:

- **JSON text frames with base64 bodies**, not a custom binary framing.
  MCP payloads are JSON-RPC/SSE text already; the base64 overhead buys a
  format you can log and debug by eye. Large bodies are split into
  `MAX_CHUNK_BYTES` (256 KiB) pieces so one big frame cannot head-of-line
  block another in-flight request sharing the same WebSocket (for example a
  long-lived `GET` listen stream next to a `POST` tool call).
- **The runner always targets its own configured `localMcpUrl`**, ignoring
  the `path` field of the request frame beyond forwarding the query string.
  MCP RepoBridge only ever serves one fixed path (`/mcp`); there is nothing
  for the runner to route between.
- **Hop-by-hop headers are stripped** on both hops (`Host`, `Connection`,
  `Content-Length`, `Transfer-Encoding`, `Upgrade`, `TE`, `Trailer`,
  `Proxy-Authenticate`, `Proxy-Authorization`); everything else, notably
  `Authorization` and `Origin`, passes through unchanged so the runtime's
  existing bearer-token and Origin checks keep working exactly as they do
  for every other tunnel mode.
- **Keepalive is a plain text frame answered by the runtime.** The relay
  object hibernates, so it never pings the runner. The runner sends
  `mcp-repobridge:ping` every `relay.heartbeatIntervalMs` (default 25s) and
  the runtime replies `mcp-repobridge:pong` through
  `setWebSocketAutoResponse`, without waking the object. The runner counts
  *any* inbound frame as life and reconnects if none arrives within
  `relay.heartbeatTimeoutMs` (default 75s), which catches a connection that
  died silently behind a NAT or firewall. The interval must be smaller than
  the timeout; the config is rejected otherwise. A pong only proves the
  connection to the edge is alive, not that the relay object is healthy.

## Design decisions and trade-offs

**Hibernation WebSocket API.** The runner socket is accepted with
`ctx.acceptWebSocket()`, and message/close/error arrive as class methods. When
nothing is in flight the object holds no timer, so the runtime may evict it
(about 10s idle) while the socket stays open at the edge; the next frame or
request rebuilds it. That is why state is split three ways: storage holds the
secret hash, timestamps and `activeAttachId`; each socket's attachment holds
`{ attachId, runner }`; only requests being proxied right now live in memory
(`pending`). The active socket is found with
`ctx.getWebSockets(activeAttachId)`, so `runnerAttached` and the runner
identity shown in the console are derived from the live socket rather than
cached in a field.

Two things stop an in-flight request from being cut off or leaked:

- While any request is in flight the object runs an interval (a scheduled
  timer is a documented hibernation blocker), so it is never evicted
  mid-stream.
- On each tick it writes an SSE comment (`: keepalive`) into every open
  `text/event-stream` response. An idle event stream is otherwise never
  written to, so a client that disconnected would be invisible. A failed
  write, or `request.signal` (compatibility flag `enable_request_signal`),
  ends the request: it is dropped, its response stream is **closed** (to the
  runtime a body that never ends is still a request in flight, which would
  keep the object resident forever) and `cancel` is sent to the runner so the
  local request is aborted too. Detection takes roughly two to three
  heartbeat intervals (15s by default): on local `workerd` the abort surfaced
  after a failed write, not at the instant of disconnect, and did not fire
  at all for a client that left before the response headers (the 30s head
  timeout covers that case). The comment is only written between events, so
  it can never land inside a half-sent one.

**Cost.** Duration is billed per second the object is awake, at 128 MB
(0.128 GB) whatever it really uses. The free plan allows 13,000 GB-s per day,
about 101,000 awake-seconds across every Durable Object on the account (the
registry included). What keeps a connector awake is a request in flight, not a
runner being attached: an attached but idle connector is evicted and costs
nothing (Cloudflare states that an object idle and eligible for hibernation is
not billed, even before it is actually evicted). Rough numbers: 500 MCP calls a day at about 3s each is ~1,500
awake-seconds, ~190 GB-s (under 2% of the allowance); an MCP client that holds
a standalone SSE stream open for an hour costs ~460 GB-s. The earlier design
kept the object awake around the clock while a runner was attached, ~11,000
GB-s a day per connector, so the free plan covered one connector at most.
Requests are billed too (100,000 a day free): each proxied call is one request
plus the runner's response frames at Cloudflare's 20:1 message ratio, and the
keepalive is answered by the runtime. These are estimates from Cloudflare's
published pricing, not measurements of a deployed Worker.

Two optional Worker variables tune timing: `RELAY_HEAD_TIMEOUT_MS` (how long a
request waits for the runner's response headers, default 30000) and
`RELAY_STREAM_HEARTBEAT_MS` (the in-flight tick above, default 15000). The
test suite sets short values.

What the tests cover: `relay/test/hibernation.test.ts` uses
`evictDurableObject()` to tear the object down the way hibernation does, then
checks that the runner is still attached and identified, that proxying and
rotate still work, and that a replaced connection's late close leaves the
replacement alone. The production edge's actual eviction timing and billing
are Cloudflare's; only a local `workerd` was exercised.

**One active runner per connector.** Attaching replaces any previous runner
connection for that connector (closed with code `4000`). This favors
resilience (a reconnecting runner after a network blip does not get stuck
behind a half-dead old socket) over strict exclusivity.

**The connector index is a cache, not a source of truth.** Listing connectors
needs something that knows every id, which the per-connector objects cannot
be (ids are one-way `idFromName` hashes). The registry object described under
"Admin console" holds that index; the pairing-secret hash in each connector's
own storage stays the only thing that authorizes a runner.

**Admin token checked in the Worker, pairing secret checked in the Durable
Object.** The admin token gates who may call `/admin/connectors/*` at all
(checked before a Durable Object is even reached); the pairing secret gates
who may attach as a specific connector's runner (checked inside that
connector's own Durable Object, since only it knows its own secret's hash).

## Known limitations

- CORS preflight (`OPTIONS`) on `/mcp/:id` is proxied through the runner like
  any other method, so it also returns `503` while no runner is attached.
  This matches "the whole endpoint is down until a runner connects," which
  is the intended behavior, but means preflight cannot be answered by the
  Worker alone.
- Revoking or rotating a connector while a runner is attached force-closes
  that WebSocket; the runner will log the disconnect and keep retrying with
  its old (now-invalid) pairing secret until you restart it with the new one
  (`secure_bridge.mjs rotate` already does this for you).
- The relay does not re-implement Origin allow-listing or rate limiting; it
  deliberately defers all MCP-level policy to the existing local runtime so
  there is exactly one place that enforces it.
- `runnerAttached` means the socket is open from the edge's point of view. A
  runner that vanished without closing (a laptop that went to sleep) can look
  attached until its watchdog reconnects, or until a request times out (30s,
  then `502` and a `cancel`).
- An MCP client that keeps a standalone `GET` stream open keeps the object
  awake for as long as it does; that time is what you pay for.
- There is no backpressure from the client to the runner and no cap on
  concurrent requests: a fast runner, or a flood of unauthenticated requests
  (the `/mcp/*` route has no credential check of its own; the local runtime
  performs it), is buffered in the object's memory.

## Troubleshooting

`curl https://<worker>/healthz` should return `ok` with no auth.

`GET /admin/connectors/<id>` (with the admin token) reports `provisioned`,
`runnerAttached`, and the last attach time; use it to check whether the
Worker thinks a runner is currently connected.

A `503` from `/mcp/<id>` means the Worker/Durable Object is fine but no
runner is attached; check `<project>/.secure-mcp/relay-runner.err.log`.

A `502` from `/mcp/<id>` means a runner was attached but reported an error
for that specific request (for example, the local MCP runtime was not
reachable at `relay.localMcpUrl`); the error message is included in the
JSON body.

## Admin console

The deployed Worker also serves a small React admin console at its root URL
(`https://<worker>/`) covering every admin operation described above:
listing all connectors with live attach status, creating a connector
(revealing its pairing secret once), rotating a secret, revoking a
connector, and copying a connector's full `/mcp/<id>` URL for pasting into
ChatGPT. It is an additive UI over the same `/admin/*` JSON API; nothing
about `scripts/secure_bridge.mjs` or the API itself changes because the
console exists.

### Single-user login

The console has one account for the project owner. Console sign-in and OAuth
consent use `RELAY_ADMIN_PASSWORD`, or `RELAY_ADMIN_TOKEN` on deployments
where the password is unset. Signing in exchanges the password for a session.

```text
POST /admin/session   { "password": "<RELAY_ADMIN_PASSWORD>" }
  -> 200 + Set-Cookie: relay_session=<opaque token>; Path=/admin; HttpOnly; SameSite=Strict[; Secure]
DELETE /admin/session
  -> 200 + a cookie that immediately clears the session, both client- and server-side
```

`/admin/*` now accepts *either* credential, checked in this order:

1. `Authorization: Bearer <RELAY_ADMIN_TOKEN>` - unchanged, what
   `scripts/secure_bridge.mjs` and any other script use.
2. `Cookie: relay_session=<token>` - set by the login endpoint above, used by
   the browser console.

Sessions are server-side and revocable (stored, as a SHA-256 hash rather
than the raw token, in the same registry Durable Object described below),
last 12 hours, and are invalidated immediately on logout. They are a
separate credential from the pairing secret and from the MCP bearer token;
compromising one does not compromise the others.

Five wrong passwords lock the global console login for five minutes. The
failure count resets when the lock expires or when login succeeds.

OAuth consent keeps a per-client lock and also counts incorrect approval
passwords across the entire relay. Ten failures within five minutes pause
approval until that window ends. Further attempts leave the expiry unchanged.
A successful console sign-in clears the shared approval budget. Denying an
OAuth request and signing in to the console remain available during the OAuth
approval lockout.

The registry also enforces per-minute request limits. Limited endpoints respond
with `429` and a `Retry-After` header. The counters survive Worker restarts.

| Action | Per IP | Per connector | Global |
| --- | ---: | ---: | ---: |
| Scripted admin Bearer authentication | 120 | | 600 |
| Console login | 12 | | 60 |
| Console session authentication and logout | 120 | | 600 |
| OAuth consent submission | 20 | 60 | 300 |
| OAuth dynamic client registration | 20 | 60 | 300 |
| OAuth authorization initiation | 30 | 100 | 600 |

Each connector can retain 100 dynamically registered clients and 100 pending
authorization requests, with at most 10 pending requests per client. Pending
requests expire after 10 minutes. At capacity, registration evicts the oldest
eligible client. Active grants, pending consent, and unexpired authorization
codes protect a client from eviction.

### Why a cookie is safe here without a separate CSRF token

The console is only ever fetched same-origin (it is served by the same
Worker whose API it calls), and `/admin/*` sends no CORS headers - so even
if a third-party page could somehow induce a request, it could not read the
response, and `SameSite=Strict` means the browser will not even attach the
session cookie to a request that originated from another site in the first
place. This is why the console's `fetch()` calls are all explicit about
`credentials: "same-origin"` rather than relying on a default, and why no
additional CSRF token scheme was added.

Two caveats. `SameSite` is a *site* boundary, not an origin one: because
`workers.dev` is on the public suffix list, two Workers under the same
account subdomain (`a.<you>.workers.dev`, `b.<you>.workers.dev`) are the same
site, so only deploy Workers you trust next to this one, or use a custom
domain. And the cookie's `Path=/admin` scope is what keeps it away from the
runner-served `/mcp/*` routes.

### The connector index (registry Durable Object)

Listing "every connector that exists" is something no single per-connector
`RelayConnector` instance can answer about itself. `src/registry.ts` adds
one more Durable Object class, `ConnectorRegistry`, always addressed as a
single global singleton (`idFromName("registry")`). It holds two unrelated
things that are both inherently global rather than per-connector:

- A small index table (connector id, label, createdAt, rotatedAt) used only
  to answer `GET /admin/connectors`.
- The console's login sessions, login lockout, and shared OAuth approval budget.

This index is a **best-effort cache, not a source of truth**: the pairing
secret hash that actually authorizes a runner attach lives only in each
connector's own Durable Object storage, exactly as before this console
existed. `RelayConnector`'s provision/rotate/revoke handlers write to this
index after their own state change succeeds, wrapped so a registry write
failure never fails the primary operation. `GET /admin/connectors` fans out
to each indexed connector's own `GET /admin/connectors/:id` (the same
status endpoint described above) to get live `runnerAttached`/`lastAttachAt`
data, and self-heals by dropping (and asking the registry to forget) any
indexed id whose own Durable Object reports itself unprovisioned - so a
missed registry write can only ever produce a temporarily stale list entry,
never a wrong permission decision.

### Building and deploying the console

The console is a separate Vite/React project at `relay/console/`, built to
static files and served by this same Worker via Cloudflare's Static Assets
feature (`[assets]` in `wrangler.toml`, bound as `env.ASSETS`). `npm run
deploy` and `npm run dev` in `relay/` both build the console first
automatically; see `relay/README.md` for the by-hand commands and local
frontend development with hot reload against a running `wrangler dev`.

### Direct editing and deferred OAuth authorization

For a project in `workspace-direct-edit`, the local runtime requests
`HEAD /mcp/<connectorId>` with the initiating access token just before
publishing selected command outputs. The OAuth Connector checks the token,
active grant and scope in its own storage, then replies with a 204 and
`X-RepoBridge-Grant-Active: 1`. This check has no dependence on the runner
being attached and uses no administrator credential. If the check fails,
the local task reports that the outputs could not be saved.

Use a Worker version with this grant check when enabling Docker output
writeback for OAuth clients. File edits and read-only Docker validation use
their existing MCP request authentication.
