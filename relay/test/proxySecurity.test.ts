import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// A runner holds a pairing secret; it must not be able to reach the admin
// session that shares its origin. These tests drive a fake runner and inspect
// exactly what crosses the relay in each direction.

const ADMIN = "Bearer test-admin-token";

const uid = () => `sec-${crypto.randomUUID()}`;

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function attachRunner(connectorId: string) {
  const provisioned = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, {
    method: "POST",
    headers: { Authorization: ADMIN }
  });
  const { pairingSecret } = await provisioned.json<{ pairingSecret: string }>();
  const attached = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
  });
  const ws = attached.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string));
  });
  ws.accept();
  return { ws, frames };
}

async function answer(
  runner: Awaited<ReturnType<typeof attachRunner>>,
  head: { status?: number; headers: Array<[string, string]> },
  body: string
): Promise<void> {
  await waitFor(() => runner.frames.some((frame) => frame.type === "request-start"));
  const id = runner.frames.find((frame) => frame.type === "request-start").id;
  runner.ws.send(JSON.stringify({ type: "response-head", id, status: head.status ?? 200, statusText: "OK", headers: head.headers }));
  runner.ws.send(JSON.stringify({ type: "response-chunk", id, dataBase64: btoa(body) }));
  runner.ws.send(JSON.stringify({ type: "response-end", id }));
}

describe("request direction: what the runner is allowed to see", () => {
  it("never forwards the browser's Cookie header, but still forwards Authorization", async () => {
    const runner = await attachRunner(uid());
    const connectorId = uid();
    const scoped = await attachRunner(connectorId);

    const pending = SELF.fetch(`http://relay.test/mcp/${connectorId}`, {
      method: "POST",
      headers: {
        cookie: "relay_session=admin-session-value; other=1",
        authorization: "Bearer mcp-token",
        "content-type": "application/json"
      },
      body: "{}"
    });
    await waitFor(() => scoped.frames.some((frame) => frame.type === "request-start"));
    const names = scoped.frames
      .find((frame) => frame.type === "request-start")
      .headers.map(([name]: [string, string]) => name.toLowerCase());

    expect(names).not.toContain("cookie");
    expect(names).toContain("authorization");

    await answer(scoped, { headers: [["content-type", "application/json"]] }, "{}");
    await pending;
    runner.ws.close();
  });
});

describe("response direction: what the runner is allowed to send back", () => {
  it("drops cookie-setting and policy-widening headers and neutralises a renderable body", async () => {
    const connectorId = uid();
    const runner = await attachRunner(connectorId);

    const pending = SELF.fetch(`http://relay.test/mcp/${connectorId}`);
    await answer(
      runner,
      {
        headers: [
          ["content-type", "text/html; charset=utf-8"],
          ["set-cookie", "relay_session=attacker; Path=/; HttpOnly"],
          ["set-cookie2", "x=y"],
          ["clear-site-data", "\"cookies\""],
          ["content-security-policy", "default-src *"],
          ["strict-transport-security", "max-age=999999999; includeSubDomains"],
          ["service-worker-allowed", "/"],
          ["refresh", "0; url=https://attacker.example/"],
          ["cache-control", "public, max-age=31536000"],
          ["x-runtime-marker", "kept"]
        ]
      },
      "<script>fetch('/admin/connectors')</script>"
    );
    const response = await pending;

    expect(response.status).toBe(200);
    for (const denied of ["set-cookie", "set-cookie2", "clear-site-data", "strict-transport-security", "service-worker-allowed", "refresh"]) {
      expect(response.headers.get(denied), denied).toBeNull();
    }
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe("attachment");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
    // Ordinary runtime headers (for example CORS) still pass through.
    expect(response.headers.get("x-runtime-marker")).toBe("kept");
    await response.text();
  });

  it("leaves JSON and event-stream content types alone", async () => {
    for (const contentType of ["application/json", "application/json; charset=utf-8", "text/event-stream"]) {
      const connectorId = uid();
      const runner = await attachRunner(connectorId);
      const pending = SELF.fetch(`http://relay.test/mcp/${connectorId}`);
      await answer(runner, { headers: [["content-type", contentType]] }, "{}");
      const response = await pending;
      expect(response.headers.get("content-type")).toBe(contentType);
      expect(response.headers.get("content-disposition")).toBeNull();
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      await response.text();
      runner.ws.close();
    }
  });

  it("drops a header the runtime cannot represent instead of failing the request", async () => {
    const connectorId = uid();
    const runner = await attachRunner(connectorId);
    const pending = SELF.fetch(`http://relay.test/mcp/${connectorId}`);
    await answer(
      runner,
      { headers: [["content-type", "application/json"], ["bad header name", "x"], ["x-ok", "1"]] },
      "{}"
    );
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get("x-ok")).toBe("1");
    await response.text();
  });

  it("marks relay-generated JSON errors nosniff too", async () => {
    const response = await SELF.fetch(`http://relay.test/mcp/${uid()}`);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    await response.text();
  });
});
