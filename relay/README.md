# mcp-repobridge-relay (Cloudflare Worker)

Optional Worker + Durable Object that gives `mcp-repobridge` a stable public
URL per project, independent of where or how often the actual MCP runtime
restarts. See [`../docs/13-worker-relay.md`](../docs/13-worker-relay.md) for
the full design, security model, and usage guide from the `secure_bridge.mjs`
side. This file only covers this package itself.

This is a separate npm package (own `package.json`/lockfile/`node_modules`),
not a workspace of the root project, so working on the core MCP runtime
never requires installing Wrangler or downloading `workerd`.

## Install

```bash
npm install
npm install --prefix console
```

Two separate npm projects: this one (the Worker + Durable Objects) and
`console/` (the React admin UI it serves). Building or deploying from here
builds the console automatically; you only need `npm install --prefix
console` once up front so its own dependencies exist.

## Develop locally

```bash
npm run dev
```

Builds the console, then runs `wrangler dev`, a real local `workerd`
instance serving both the API and the built console at
`http://localhost:8787/`. Provide local admin credentials via a `.dev.vars` file
(gitignored):

```text
RELAY_ADMIN_TOKEN="local-machine-token"
RELAY_ADMIN_PASSWORD="local-console-password"
```

Log in at `http://localhost:8787/` with `RELAY_ADMIN_PASSWORD`.

### Console frontend with hot reload

`npm run dev` above serves the console as a static build (no hot reload on
edits). For active frontend work, run the Worker and the Vite dev server
side by side:

```bash
npx wrangler dev            # terminal 1, from relay/
npm run dev --prefix console  # terminal 2
```

`console/vite.config.ts` proxies `/admin`, `/mcp`, `/relay`, and `/healthz`
to `http://127.0.0.1:8787` (wrangler's default port), so open
`http://localhost:5173/` (Vite's default) instead and edits under
`console/src/` hot-reload against the real running Worker.

## Test

```bash
npm test
```

Runs against a real Workers runtime via `@cloudflare/vitest-pool-workers`
(not a mock): connector provision/rotate/revoke/attach flows, an end-to-end
WebSocket proxy round trip with a fake runner, the `ConnectorRegistry`
Durable Object in isolation, and the admin console's login/session/lockout
HTTP endpoints. The console frontend has its own `npm run lint --prefix
console` (type-check only; there is no separate frontend test suite).

## Type-check

```bash
npm run lint
```

Type-checks the Worker/Durable Object source only. For the console:

```bash
npm run lint --prefix console
```

## Deploy

```bash
npx wrangler login
npx wrangler secret put RELAY_ADMIN_TOKEN
npx wrangler secret put RELAY_ADMIN_PASSWORD
npm run deploy
```

`npm run deploy` builds the console, then runs `wrangler deploy`, which
prints the Worker's public URL
(`https://<name>.<subdomain>.workers.dev` by default). Re-running
`npm run deploy` after code changes updates the same Worker in place; it does
not change the URL or invalidate provisioned connectors (their state lives in
Durable Object storage, not in the deployed code).

Use `RELAY_ADMIN_TOKEN` for scripted Bearer authentication and a different
value for `RELAY_ADMIN_PASSWORD`, which authenticates browser console sign-in
and OAuth consent. Existing deployments with only `RELAY_ADMIN_TOKEN` can
continue to use it in the browser until `RELAY_ADMIN_PASSWORD` is set.

## Layout

```text
src/worker.ts      Public HTTP entry point: routing + admin-token gate.
src/connector.ts   Durable Object: one instance per connector id. Owns the
                    pairing secret, the runner WebSocket, and the HTTP<->WS
                    proxy loop.
src/registry.ts    Durable Object (single global instance): the
                    cross-connector listing index, plus the admin console's
                    login sessions and brute-force lockout counter.
src/security.ts    Pairing-secret hashing/generation helpers.
src/protocol.ts    Wire protocol. Mirrored at ../src/relay/protocol.ts for
                    the Node-side runner; keep both copies identical.
console/           React + Tailwind admin UI, built to static files and
                    served by this same Worker (see wrangler.toml's
                    [assets] block). See docs/13-worker-relay.md for the
                    console's login/session design.
```

## Rotating or revoking a connector directly

Normally do this through `npm run --silent bridge -- rotate` in the main
repo, which also restarts the local runner with the new secret. To do it by
hand:

```bash
curl -X POST https://<worker>/admin/connectors/<id>/rotate \
  -H "Authorization: Bearer $RELAY_ADMIN_TOKEN"

curl -X DELETE https://<worker>/admin/connectors/<id> \
  -H "Authorization: Bearer $RELAY_ADMIN_TOKEN"
```
