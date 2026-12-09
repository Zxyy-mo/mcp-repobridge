import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { listConnectors, login } from "../relay/console/src/lib/api.js";

afterEach(() => vi.unstubAllGlobals());

it("labels the browser login field as the relay admin password", async () => {
  const page = await readFile(new URL("../relay/console/src/pages/Login.tsx", import.meta.url), "utf8");
  expect(page).toMatch(/<Label htmlFor="password">Relay admin password<\/Label>/);
});

it("bypasses browser caches for admin fetches and uses the public MCP origin returned by the Worker", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ publicOrigin: "https://public.example", connectors: [{ connectorId: "test" }] }));
  vi.stubGlobal("fetch", fetch);
  await login("test-password");
  expect(await listConnectors()).toEqual([{ connectorId: "test", mcpUrl: "https://public.example/mcp/test" }]);
  for (const [, init] of fetch.mock.calls) {
    expect(init).toMatchObject({ cache: "no-store", credentials: "same-origin" });
  }
});
