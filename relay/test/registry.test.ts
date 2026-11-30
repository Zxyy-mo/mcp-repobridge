import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Direct RPC-level tests against ConnectorRegistry, bypassing worker.ts's
// HTTP routes. Each test uses its own uniquely-named instance (unlike the
// single production "registry" singleton) so tests never see each other's
// connectors, sessions, or lockout counters.
function freshRegistry() {
  const id = env.REGISTRY.idFromName(`test-registry-${crypto.randomUUID()}`);
  return env.REGISTRY.get(id);
}

describe("ConnectorRegistry: connector index", () => {
  it("lists nothing before any connector is recorded", async () => {
    const registry = freshRegistry();
    expect(await registry.list()).toEqual([]);
  });

  it("records a provisioned connector and lists it", async () => {
    const registry = freshRegistry();
    await registry.recordProvisioned("conn-a", "Alpha", "2024-01-01T00:00:00.000Z");
    const list = await registry.list();
    expect(list).toEqual([{ connectorId: "conn-a", label: "Alpha", createdAt: "2024-01-01T00:00:00.000Z", rotatedAt: null }]);
  });

  it("updates rotatedAt without touching createdAt or label", async () => {
    const registry = freshRegistry();
    await registry.recordProvisioned("conn-a", "Alpha", "2024-01-01T00:00:00.000Z");
    await registry.recordRotated("conn-a", "2024-02-01T00:00:00.000Z");
    const [entry] = await registry.list();
    expect(entry).toEqual({
      connectorId: "conn-a",
      label: "Alpha",
      createdAt: "2024-01-01T00:00:00.000Z",
      rotatedAt: "2024-02-01T00:00:00.000Z"
    });
  });

  it("removes a connector from the index", async () => {
    const registry = freshRegistry();
    await registry.recordProvisioned("conn-a", "Alpha", "2024-01-01T00:00:00.000Z");
    await registry.remove("conn-a");
    expect(await registry.list()).toEqual([]);
  });

  it("re-provisioning the same id overwrites label and createdAt (idempotent upsert)", async () => {
    const registry = freshRegistry();
    await registry.recordProvisioned("conn-a", "Old label", "2024-01-01T00:00:00.000Z");
    await registry.recordProvisioned("conn-a", "New label", "2024-03-01T00:00:00.000Z");
    const [entry] = await registry.list();
    expect(entry.label).toBe("New label");
    expect(entry.createdAt).toBe("2024-03-01T00:00:00.000Z");
  });
});

describe("ConnectorRegistry: sessions", () => {
  it("validates a freshly created session", async () => {
    const registry = freshRegistry();
    await registry.createSession("hash-1", Date.now() + 60_000);
    expect(await registry.validateSession("hash-1")).toBe(true);
  });

  it("rejects an unknown session hash", async () => {
    const registry = freshRegistry();
    expect(await registry.validateSession("never-created")).toBe(false);
  });

  it("rejects an already-expired session without needing to fake time", async () => {
    const registry = freshRegistry();
    await registry.createSession("hash-expired", Date.now() - 1000);
    expect(await registry.validateSession("hash-expired")).toBe(false);
  });

  it("deleteSession invalidates a previously valid session", async () => {
    const registry = freshRegistry();
    await registry.createSession("hash-2", Date.now() + 60_000);
    await registry.deleteSession("hash-2");
    expect(await registry.validateSession("hash-2")).toBe(false);
  });
});

describe("ConnectorRegistry: login lockout", () => {
  it("is unlocked with no recorded failures", async () => {
    const registry = freshRegistry();
    expect(await registry.checkLoginLock()).toEqual({ locked: false, retryAfterMs: 0 });
  });

  it("stays unlocked below the failure threshold", async () => {
    const registry = freshRegistry();
    for (let i = 0; i < 4; i += 1) {
      const result = await registry.recordLoginFailure();
      expect(result.locked).toBe(false);
    }
    expect((await registry.checkLoginLock()).locked).toBe(false);
  });

  it("locks out after reaching the failure threshold", async () => {
    const registry = freshRegistry();
    let lastResult;
    for (let i = 0; i < 5; i += 1) {
      lastResult = await registry.recordLoginFailure();
    }
    expect(lastResult?.locked).toBe(true);
    expect(lastResult?.retryAfterMs).toBeGreaterThan(0);
    const lockState = await registry.checkLoginLock();
    expect(lockState.locked).toBe(true);
  });

  it("a successful login resets the failure counter", async () => {
    const registry = freshRegistry();
    for (let i = 0; i < 3; i += 1) await registry.recordLoginFailure();
    await registry.recordLoginSuccess();
    expect((await registry.checkLoginLock()).locked).toBe(false);
    // Three more failures should not lock (counter was reset), only five would.
    for (let i = 0; i < 3; i += 1) await registry.recordLoginFailure();
    expect((await registry.checkLoginLock()).locked).toBe(false);
  });

  it("continued failures while already locked keep extending the lockout", async () => {
    const registry = freshRegistry();
    for (let i = 0; i < 5; i += 1) await registry.recordLoginFailure();
    const first = await registry.checkLoginLock();
    const again = await registry.recordLoginFailure();
    expect(again.locked).toBe(true);
    expect(again.retryAfterMs).toBeGreaterThan(0);
    // Not a strict timing assertion (both calls happen within the same
    // millisecond in a fast test run); this just confirms the extension
    // path executes without error and still reports locked.
    expect(first.locked).toBe(true);
  });
});
