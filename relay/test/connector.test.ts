import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ADMIN = "Bearer test-admin-token";

function uniqueConnectorId(): string {
  return `conn-${crypto.randomUUID()}`;
}

async function provision(connectorId: string, label?: string): Promise<{ pairingSecret: string; label: string | null; createdAt: string }> {
  const response = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, {
    method: "POST",
    headers: { Authorization: ADMIN, "content-type": "application/json" },
    body: label ? JSON.stringify({ label }) : undefined
  });
  expect(response.status).toBe(201);
  return response.json();
}

describe("admin API", () => {
  it("rejects provisioning without an admin token", async () => {
    const response = await SELF.fetch(`https://relay.test/admin/connectors/${uniqueConnectorId()}`, { method: "POST" });
    expect(response.status).toBe(401);
  });

  it("rejects an incorrect admin token", async () => {
    const response = await SELF.fetch(`https://relay.test/admin/connectors/${uniqueConnectorId()}`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token" }
    });
    expect(response.status).toBe(401);
  });

  it("provisions a connector and returns a pairing secret once", async () => {
    const connectorId = uniqueConnectorId();
    const body = await provision(connectorId, "my project");
    expect(typeof body.pairingSecret).toBe("string");
    expect(body.pairingSecret.length).toBeGreaterThan(20);
    expect(body.label).toBe("my project");
  });

  it("rejects oversized or malformed connector bodies before changing state", async () => {
    const connectorId = uniqueConnectorId();
    const url = `https://relay.test/admin/connectors/${connectorId}`;
    const headers = { Authorization: ADMIN, "Content-Type": "application/json" };
    const oversized = JSON.stringify({ label: "é".repeat(8_192) });

    expect((await SELF.fetch(url, { method: "POST", headers, body: oversized })).status).toBe(413);
    expect((await SELF.fetch(url, { method: "POST", headers, body: "{" })).status).toBe(400);
    const created = await provision(connectorId);
    expect(created.label).toBeNull();

    expect((await SELF.fetch(url, { method: "PATCH", headers, body: oversized })).status).toBe(413);
    expect((await SELF.fetch(url, { method: "PATCH", headers, body: "[]" })).status).toBe(400);
    const status = await SELF.fetch(url, { headers });
    expect(await status.json()).toMatchObject({ label: null, authMode: "bearer" });
  });

  it("refuses to provision the same connector twice", async () => {
    const connectorId = uniqueConnectorId();
    await provision(connectorId);
    const response = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, {
      method: "POST",
      headers: { Authorization: ADMIN }
    });
    expect(response.status).toBe(409);
  });

  it("reports status for a provisioned connector", async () => {
    const connectorId = uniqueConnectorId();
    await provision(connectorId, "status-project");
    const response = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, {
      method: "GET",
      headers: { Authorization: ADMIN }
    });
    expect(response.status).toBe(200);
    const body = await response.json<{ provisioned: boolean; label: string | null; runnerAttached: boolean; supportsPlannedAuthModeChange: boolean }>();
    expect(body.supportsPlannedAuthModeChange).toBe(true);
    expect(body.provisioned).toBe(true);
    expect(body.label).toBe("status-project");
    expect(body.runnerAttached).toBe(false);
  });

  it("rotates the pairing secret, invalidating the old one", async () => {
    const connectorId = uniqueConnectorId();
    const original = await provision(connectorId);
    const rotateResponse = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}/rotate`, {
      method: "POST",
      headers: { Authorization: ADMIN }
    });
    expect(rotateResponse.status).toBe(200);
    const rotated = await rotateResponse.json<{ pairingSecret: string }>();
    expect(rotated.pairingSecret).not.toBe(original.pairingSecret);

    const attachWithOldSecret = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${original.pairingSecret}` }
    });
    expect(attachWithOldSecret.status).toBe(401);
  });

  it("404s rotate for a connector that was never provisioned", async () => {
    const response = await SELF.fetch(`https://relay.test/admin/connectors/${uniqueConnectorId()}/rotate`, {
      method: "POST",
      headers: { Authorization: ADMIN }
    });
    expect(response.status).toBe(404);
  });

  it("revokes a connector so it can no longer be used", async () => {
    const connectorId = uniqueConnectorId();
    const provisioned = await provision(connectorId);
    const revokeResponse = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, {
      method: "DELETE",
      headers: { Authorization: ADMIN }
    });
    expect(revokeResponse.status).toBe(204);

    const statusResponse = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, {
      method: "GET",
      headers: { Authorization: ADMIN }
    });
    const status = await statusResponse.json<{ provisioned: boolean }>();
    expect(status.provisioned).toBe(false);

    const attachResponse = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${provisioned.pairingSecret}` }
    });
    expect(attachResponse.status).toBe(404);
  });

  it("rejects an invalid connector id shape", async () => {
    const response = await SELF.fetch("https://relay.test/admin/connectors/not valid id!", {
      method: "POST",
      headers: { Authorization: ADMIN }
    });
    expect(response.status).toBe(400);
  });
});

describe("MCP proxy", () => {
  it("returns 503 when no runner is attached", async () => {
    const connectorId = uniqueConnectorId();
    await provision(connectorId);
    const response = await SELF.fetch(`http://relay.test/mcp/${connectorId}`);
    expect(response.status).toBe(503);
  });

  it("returns 404 for a connector that was never provisioned", async () => {
    const response = await SELF.fetch(`http://relay.test/mcp/${uniqueConnectorId()}`);
    expect(response.status).toBe(404);
  });

  it("rejects attach with the wrong pairing secret", async () => {
    const connectorId = uniqueConnectorId();
    await provision(connectorId);
    const response = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Upgrade: "websocket", Authorization: "Bearer wrong-secret" }
    });
    expect(response.status).toBe(401);
  });

  it("requires a websocket upgrade on the attach route", async () => {
    const connectorId = uniqueConnectorId();
    const { pairingSecret } = await provision(connectorId);
    const response = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Authorization: `Bearer ${pairingSecret}` }
    });
    expect(response.status).toBe(426);
  });

  it("proxies a POST request end to end through an attached fake runner", async () => {
    const connectorId = uniqueConnectorId();
    const { pairingSecret } = await provision(connectorId);

    const attachResponse = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
    });
    expect(attachResponse.status).toBe(101);
    const runnerSocket = attachResponse.webSocket;
    if (!runnerSocket) throw new Error("Expected a client WebSocket on the 101 response.");
    runnerSocket.accept();

    const received: unknown[] = [];
    runnerSocket.addEventListener("message", (event) => {
      received.push(JSON.parse(event.data as string));
    });
    runnerSocket.send(JSON.stringify({ type: "hello", version: 1, connectorId, runnerName: "test", runnerVersion: "0" }));
    await waitFor(() => received.some((m: any) => m.type === "hello-ack"));

    const proxyPromise = SELF.fetch(`http://relay.test/mcp/${connectorId}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-header": "abc" },
      body: JSON.stringify({ ping: true })
    });

    await waitFor(() => received.some((m: any) => m.type === "request-start"));
    const requestStart = received.find((m: any) => m.type === "request-start") as any;
    expect(requestStart.method).toBe("POST");
    expect(requestStart.headers.some(([name, value]: [string, string]) => name.toLowerCase() === "x-test-header" && value === "abc")).toBe(true);
    const sentBody = JSON.parse(atob(requestStart.bodyBase64));
    expect(sentBody).toEqual({ ping: true });

    runnerSocket.send(JSON.stringify({
      type: "response-head",
      id: requestStart.id,
      status: 201,
      statusText: "Created",
      headers: [["content-type", "application/json"]]
    }));
    runnerSocket.send(JSON.stringify({ type: "response-chunk", id: requestStart.id, dataBase64: btoa("{\"ok\":") }));
    runnerSocket.send(JSON.stringify({ type: "response-chunk", id: requestStart.id, dataBase64: btoa("true}") }));
    runnerSocket.send(JSON.stringify({ type: "response-end", id: requestStart.id }));

    const proxyResponse = await proxyPromise;
    expect(proxyResponse.status).toBe(201);
    expect(await proxyResponse.json()).toEqual({ ok: true });
  });

  it("streams multiple chunks incrementally for a long-lived response", async () => {
    const connectorId = uniqueConnectorId();
    const { pairingSecret } = await provision(connectorId);
    const attachResponse = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
    });
    const runnerSocket = attachResponse.webSocket!;
    runnerSocket.accept();

    const received: any[] = [];
    runnerSocket.addEventListener("message", (event) => {
      received.push(JSON.parse(event.data as string));
    });

    const proxyPromise = SELF.fetch(`http://relay.test/mcp/${connectorId}`);
    await waitFor(() => received.some((m) => m.type === "request-start"));
    const id = received.find((m) => m.type === "request-start").id;

    runnerSocket.send(JSON.stringify({ type: "response-head", id, status: 200, statusText: "OK", headers: [["content-type", "text/event-stream"]] }));

    const response = await proxyPromise;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    runnerSocket.send(JSON.stringify({ type: "response-chunk", id, dataBase64: btoa("data: one\n\n") }));
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("data: one\n\n");

    runnerSocket.send(JSON.stringify({ type: "response-chunk", id, dataBase64: btoa("data: two\n\n") }));
    const second = await reader.read();
    expect(decoder.decode(second.value)).toBe("data: two\n\n");

    runnerSocket.send(JSON.stringify({ type: "response-end", id }));
    const third = await reader.read();
    expect(third.done).toBe(true);
  });

  it("returns 502 when the runner reports an error before sending a head", async () => {
    const connectorId = uniqueConnectorId();
    const { pairingSecret } = await provision(connectorId);
    const attachResponse = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
    });
    const runnerSocket = attachResponse.webSocket!;
    runnerSocket.accept();
    const received: any[] = [];
    runnerSocket.addEventListener("message", (event) => {
      received.push(JSON.parse(event.data as string));
    });

    const proxyPromise = SELF.fetch(`http://relay.test/mcp/${connectorId}`);
    await waitFor(() => received.some((m) => m.type === "request-start"));
    const id = received.find((m) => m.type === "request-start").id;
    runnerSocket.send(JSON.stringify({ type: "response-error", id, message: "local server unreachable" }));

    const response = await proxyPromise;
    expect(response.status).toBe(502);
    const body = await response.json<{ error: string }>();
    expect(body.error).toContain("local server unreachable");
  });

  it("replaces a stale runner connection when a new one attaches", async () => {
    const connectorId = uniqueConnectorId();
    const { pairingSecret } = await provision(connectorId);
    const first = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
    });
    const firstSocket = first.webSocket!;
    firstSocket.accept();
    let firstClosed = false;
    firstSocket.addEventListener("close", () => {
      firstClosed = true;
    });

    const second = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
    });
    expect(second.status).toBe(101);
    await waitFor(() => firstClosed);

    const status = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, {
      headers: { Authorization: ADMIN }
    });
    expect((await status.json<{ runnerAttached: boolean }>()).runnerAttached).toBe(true);
  });
});

describe("Durable Object directly (env.CONNECTOR)", () => {
  it("is reachable by idFromName and produces the same instance for the same id", async () => {
    const connectorId = uniqueConnectorId();
    const id1 = env.CONNECTOR.idFromName(connectorId);
    const id2 = env.CONNECTOR.idFromName(connectorId);
    expect(id1.toString()).toBe(id2.toString());
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
