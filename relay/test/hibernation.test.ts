import { SELF, env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { RelayConnector } from "../src/connector.js";
import { KEEPALIVE_PING, KEEPALIVE_PONG } from "../src/protocol.js";

// These tests exercise the properties the Hibernation API migration must
// keep: the runner socket and everything derived from it survive the object
// being evicted from memory, per-connection state never leaks across
// connections, and nothing is left behind once a request is over.
// evictDurableObject() tears the instance down the way hibernation does
// (socket kept, memory gone, constructor re-run on the next event).

const ADMIN = "Bearer test-admin-token";
const uid = () => `hib-${crypto.randomUUID()}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

async function provision(connectorId: string): Promise<string> {
  const response = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, {
    method: "POST",
    headers: { Authorization: ADMIN }
  });
  return (await response.json<{ pairingSecret: string }>()).pairingSecret;
}

type Runner = {
  ws: WebSocket;
  frames: any[];
  texts: string[];
  closed: { code: number } | null;
};

async function attach(connectorId: string, pairingSecret: string, options: { accept?: boolean } = {}): Promise<Runner> {
  const response = await SELF.fetch(`http://relay.test/relay/${connectorId}/attach`, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  const runner: Runner = { ws, frames: [], texts: [], closed: null };
  ws.addEventListener("message", (event) => {
    const text = event.data as string;
    runner.texts.push(text);
    try {
      runner.frames.push(JSON.parse(text));
    } catch {
      // keepalive replies are plain text
    }
  });
  ws.addEventListener("close", (event) => {
    runner.closed = { code: event.code };
  });
  if (options.accept !== false) ws.accept();
  return runner;
}

async function attachWithHello(connectorId: string, name = "test-runner", version = "9.9.9"): Promise<Runner> {
  const runner = await attach(connectorId, await provision(connectorId));
  runner.ws.send(JSON.stringify({ type: "hello", version: 1, connectorId, runnerName: name, runnerVersion: version }));
  await waitFor(() => runner.frames.some((frame) => frame.type === "hello-ack"));
  return runner;
}

async function nextRequest(runner: Runner, afterCount = 0): Promise<any> {
  await waitFor(() => runner.frames.filter((frame) => frame.type === "request-start").length > afterCount);
  return runner.frames.filter((frame) => frame.type === "request-start")[afterCount];
}

const send = (runner: Runner, frame: unknown) => runner.ws.send(JSON.stringify(frame));

function reply(runner: Runner, id: string, options: { status?: number; headers?: Array<[string, string]>; body?: string } = {}): void {
  send(runner, {
    type: "response-head",
    id,
    status: options.status ?? 200,
    statusText: "",
    headers: options.headers ?? [["content-type", "application/json"]]
  });
  if (options.body) send(runner, { type: "response-chunk", id, dataBase64: btoa(options.body) });
  send(runner, { type: "response-end", id });
}

const stubFor = (connectorId: string) => env.CONNECTOR.get(env.CONNECTOR.idFromName(connectorId));
const mcp = (connectorId: string, init?: RequestInit) => SELF.fetch(`http://relay.test/mcp/${connectorId}`, init);
const adminStatus = async (connectorId: string) =>
  (await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}`, { headers: { Authorization: ADMIN } })).json<{
    runnerAttached: boolean;
    runner: { name: string; version: string } | null;
  }>();

// Private members reached through runInDurableObject: the methods are exactly
// what the disconnect paths call, and the fields are what would leak.
type Internals = {
  pending: Map<string, unknown>;
  awakeGuard: unknown;
  abandonRequest(id: string): void;
  tickInFlightGuard(): void;
};
const inside = <T>(connectorId: string, callback: (internals: Internals) => T): Promise<T> =>
  runInDurableObject<RelayConnector, T>(stubFor(connectorId) as unknown as DurableObjectStub<RelayConnector>, (instance) =>
    callback(instance as unknown as Internals)
  );

// Once a request is over nothing may remain: an entry in `pending` or a live
// guard timer keeps the object resident, which defeats hibernation.
const expectQuiescent = (connectorId: string) =>
  inside(connectorId, (internals) => {
    expect(internals.pending.size).toBe(0);
    expect(internals.awakeGuard).toBeNull();
  });

describe("hibernation", () => {
  it("keeps the runner attached, identified and proxying after the object is evicted", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);

    await evictDurableObject(stubFor(connectorId));

    expect(await adminStatus(connectorId)).toMatchObject({
      runnerAttached: true,
      runner: { name: "test-runner", version: "9.9.9" }
    });

    const call = mcp(connectorId, { method: "POST", body: JSON.stringify({ ping: true }) });
    const request = await nextRequest(runner);
    expect(JSON.parse(atob(request.bodyBase64))).toEqual({ ping: true });
    reply(runner, request.id, { body: '{"ok":true}' });
    const response = await call;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    await expectQuiescent(connectorId);
  });

  it("answers the runner keepalive itself, before and after eviction", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);

    runner.ws.send(KEEPALIVE_PING);
    await waitFor(() => runner.texts.includes(KEEPALIVE_PONG));

    await evictDurableObject(stubFor(connectorId));
    runner.texts.length = 0;
    runner.ws.send(KEEPALIVE_PING);
    await waitFor(() => runner.texts.includes(KEEPALIVE_PONG));
  });

  it("still detaches a runner on rotate when the object was evicted", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    await evictDurableObject(stubFor(connectorId));

    const rotated = await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}/rotate`, {
      method: "POST",
      headers: { Authorization: ADMIN }
    });
    expect(rotated.status).toBe(200);
    await waitFor(() => runner.closed !== null);
    expect(runner.closed?.code).toBe(4001);
    expect((await adminStatus(connectorId)).runnerAttached).toBe(false);
    expect((await mcp(connectorId)).status).toBe(503);
  });
});

describe("runner connection lifecycle", () => {
  it("reports the runner detached and answers 503 once it disconnects", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    runner.ws.close(1000, "bye");
    await waitFor(() => runner.closed !== null);

    let status = await adminStatus(connectorId);
    for (let attempt = 0; status.runnerAttached && attempt < 50; attempt += 1) {
      await sleep(20);
      status = await adminStatus(connectorId);
    }
    expect(status).toMatchObject({ runnerAttached: false, runner: null });
    expect((await mcp(connectorId)).status).toBe(503);
  });

  it("fails an in-flight request when its runner disconnects", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    await nextRequest(runner);
    runner.ws.close(1000, "bye");
    expect((await call).status).toBe(502);
    await expectQuiescent(connectorId);
  });

  it("fails an in-flight request when the runner is replaced", async () => {
    const connectorId = uid();
    const secret = await provision(connectorId);
    const first = await attach(connectorId, secret);
    const call = mcp(connectorId);
    await nextRequest(first);

    await attach(connectorId, secret);

    expect((await call).status).toBe(502);
    await expectQuiescent(connectorId);
  });

  it("fails an in-flight request when the pairing secret is rotated", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    await nextRequest(runner);

    await SELF.fetch(`https://relay.test/admin/connectors/${connectorId}/rotate`, { method: "POST", headers: { Authorization: ADMIN } });

    expect((await call).status).toBe(502);
    await expectQuiescent(connectorId);
  });

  it("does not let a replaced runner's late close abort requests on the replacement", async () => {
    const connectorId = uid();
    const secret = await provision(connectorId);
    // The old connection's client end is not accepted yet, so it processes the
    // Close the relay sent when it was replaced only after the new request is
    // in flight. Like a real runner it then answers that Close; without the
    // reply the relay's close handler never runs and this test proves nothing.
    const stale = await attach(connectorId, secret, { accept: false });
    stale.ws.addEventListener("close", (event) => {
      try {
        stale.ws.close(event.code, event.reason);
      } catch {
        // already closed
      }
    });
    const current = await attach(connectorId, secret);

    const call = mcp(connectorId);
    const request = await nextRequest(current);
    stale.ws.accept();
    await waitFor(() => stale.closed !== null);
    await sleep(150);

    reply(current, request.id, { body: '{"still":"alive"}' });
    const response = await call;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ still: "alive" });
    expect((await adminStatus(connectorId)).runnerAttached).toBe(true);
  });

  it("ignores an oversized hello and accepts a valid one afterwards", async () => {
    const connectorId = uid();
    const runner = await attach(connectorId, await provision(connectorId));
    send(runner, { type: "hello", version: 1, connectorId, runnerName: "x".repeat(5000), runnerVersion: "1" });
    await sleep(150);
    expect(runner.frames.some((frame) => frame.type === "hello-ack")).toBe(false);

    send(runner, { type: "hello", version: 1, connectorId, runnerName: "ok", runnerVersion: "1" });
    await waitFor(() => runner.frames.some((frame) => frame.type === "hello-ack"));
    expect((await adminStatus(connectorId)).runner).toEqual({ name: "ok", version: "1" });
  });
});

describe("proxying", () => {
  it("relays a 204 (CORS preflight) without a body", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId, { method: "OPTIONS", headers: { Origin: "https://chatgpt.com" } });
    const request = await nextRequest(runner);
    reply(runner, request.id, { status: 204, headers: [["access-control-allow-origin", "https://chatgpt.com"]] });
    const response = await call;
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://chatgpt.com");
    expect(await response.text()).toBe("");
    await expectQuiescent(connectorId);
  });

  it("answers 502 and cancels the runner when the response head never arrives", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    const request = await nextRequest(runner);

    const response = await call; // RELAY_HEAD_TIMEOUT_MS is 1500 in the test config
    expect(response.status).toBe(502);
    await waitFor(() => runner.frames.some((frame) => frame.type === "cancel" && frame.id === request.id));
    await expectQuiescent(connectorId);
  });

  it("releases a request abandoned before its response head", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    const request = await nextRequest(runner);

    await inside(connectorId, (internals) => internals.abandonRequest(request.id));

    // If the handler were left waiting for a head that will never come, this
    // request would never return and would keep the object resident forever.
    const outcome = await Promise.race([call.then((response) => response.status), sleep(2000).then(() => "hung" as const)]);
    expect(outcome).toBe(502);
    await waitFor(() => runner.frames.some((frame) => frame.type === "cancel" && frame.id === request.id));
    await expectQuiescent(connectorId);
  });

  it("tells the runner to cancel a request the relay is not tracking", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    send(runner, { type: "response-chunk", id: "not-a-request", dataBase64: btoa("late") });
    await waitFor(() => runner.frames.some((frame) => frame.type === "cancel" && frame.id === "not-a-request"));
  });

  it("fails only the affected request when a chunk is not valid base64", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);

    const first = mcp(connectorId);
    const request = await nextRequest(runner);
    send(runner, { type: "response-head", id: request.id, status: 200, statusText: "", headers: [["content-type", "application/json"]] });
    send(runner, { type: "response-chunk", id: request.id, dataBase64: "!!! not base64 !!!" });
    const broken = await first;
    await expect(broken.text()).rejects.toThrow();
    await waitFor(() => runner.frames.some((frame) => frame.type === "cancel" && frame.id === request.id));

    // The connection itself is untouched.
    expect((await adminStatus(connectorId)).runnerAttached).toBe(true);
    const second = mcp(connectorId);
    const next = await nextRequest(runner, 1);
    reply(runner, next.id, { body: "{}" });
    const secondResponse = await second;
    expect(secondResponse.status).toBe(200);
    expect(await secondResponse.text()).toBe("{}"); // the body must be finished before asserting nothing is left
    await expectQuiescent(connectorId);
  });

  it("leaves nothing behind when an event stream ends normally", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    const request = await nextRequest(runner);
    reply(runner, request.id, { headers: [["content-type", "text/event-stream"]], body: "data: done\n\n" });
    expect(await (await call).text()).toBe("data: done\n\n");
    await expectQuiescent(connectorId);
  });

  it("cancels the runner's request when the client abandons a streaming response", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    const request = await nextRequest(runner);
    send(runner, { type: "response-head", id: request.id, status: 200, statusText: "", headers: [["content-type", "text/event-stream"]] });
    send(runner, { type: "response-chunk", id: request.id, dataBase64: btoa("data: hi\n\n") });
    const response = await call;
    const reader = response.body!.getReader();
    await reader.read();

    await reader.cancel("client left");
    await waitFor(() => runner.frames.some((frame) => frame.type === "cancel" && frame.id === request.id), 4000);
    await expectQuiescent(connectorId);
  });

  it("ends the response stream when it abandons a request, so the object is not held awake by it", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    const request = await nextRequest(runner);
    send(runner, { type: "response-head", id: request.id, status: 200, statusText: "", headers: [["content-type", "text/event-stream"]] });
    send(runner, { type: "response-chunk", id: request.id, dataBase64: btoa("data: hi\n\n") });
    const reader = (await call).body!.getReader();
    await reader.read();

    // What the disconnect paths (request.signal, a failed heartbeat write) call.
    await inside(connectorId, (internals) => internals.abandonRequest(request.id));

    // To the runtime a body that never ends is a request still in flight, which
    // keeps the object resident. It must finish, not hang.
    const next = await Promise.race([reader.read(), sleep(2000).then(() => "hung" as const)]);
    expect(next).not.toBe("hung");
    expect((next as ReadableStreamReadResult<Uint8Array>).done).toBe(true);
    await waitFor(() => runner.frames.some((frame) => frame.type === "cancel" && frame.id === request.id));
  });
});

describe("event-stream heartbeat", () => {
  it("only writes a comment between events, never inside one", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    const request = await nextRequest(runner);
    send(runner, { type: "response-head", id: request.id, status: 200, statusText: "", headers: [["content-type", "text/event-stream"]] });
    const reader = (await call).body!.getReader();
    const decoder = new TextDecoder();
    const readText = async (): Promise<string> => {
      const next = await Promise.race([reader.read(), sleep(2000).then(() => null)]);
      if (!next || next.done) throw new Error("the stream produced nothing");
      return decoder.decode(next.value);
    };
    const chunk = (text: string) => send(runner, { type: "response-chunk", id: request.id, dataBase64: btoa(text) });
    const tick = () => inside(connectorId, (internals) => internals.tickInFlightGuard());

    // Nothing sent yet: a comment is safe.
    await tick();
    expect(await readText()).toBe(": keepalive\n\n");

    // Half an event is out. The runner splits bodies at arbitrary offsets, so a
    // tick here must add nothing: a comment now would corrupt the event.
    chunk('data: {"a":"par');
    expect(await readText()).toBe('data: {"a":"par');
    await tick();
    chunk('tial"}\n\n');
    expect(await readText()).toBe('tial"}\n\n');

    // Back on an event boundary.
    await tick();
    expect(await readText()).toBe(": keepalive\n\n");
  });

  it("treats CRLF and split line endings as event boundaries correctly", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    const request = await nextRequest(runner);
    send(runner, { type: "response-head", id: request.id, status: 200, statusText: "", headers: [["content-type", "text/event-stream"]] });
    const reader = (await call).body!.getReader();
    const decoder = new TextDecoder();
    const readText = async (): Promise<string> => decoder.decode((await reader.read()).value);
    const chunk = (text: string) => send(runner, { type: "response-chunk", id: request.id, dataBase64: btoa(text) });
    const tick = () => inside(connectorId, (internals) => internals.tickInFlightGuard());

    // "data: x\r\n" is one line terminator, not a blank line: still mid-event.
    chunk("data: x\r\n");
    expect(await readText()).toBe("data: x\r\n");
    await tick();
    // The blank line arrives in a later chunk; only now is the event complete.
    chunk("\r\n");
    expect(await readText()).toBe("\r\n");
    await tick();
    expect(await readText()).toBe(": keepalive\n\n");
  });

  it("never writes a comment into a JSON response", async () => {
    const connectorId = uid();
    const runner = await attachWithHello(connectorId);
    const call = mcp(connectorId);
    const request = await nextRequest(runner);
    send(runner, { type: "response-head", id: request.id, status: 200, statusText: "", headers: [["content-type", "application/json"]] });
    send(runner, { type: "response-chunk", id: request.id, dataBase64: btoa('{"a":') });
    const response = await call;

    await inside(connectorId, (internals) => internals.tickInFlightGuard());
    send(runner, { type: "response-chunk", id: request.id, dataBase64: btoa("1}") });
    send(runner, { type: "response-end", id: request.id });

    expect(await response.text()).toBe('{"a":1}');
    await expectQuiescent(connectorId);
  });
});
