import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REGISTERED_TOOL_NAMES, startHttpMcpServer, type RunningHttpMcpServer } from "../src/server/mcpServer.js";
import { testConfig } from "./helpers.js";

const TOKEN_ENV = "SECURE_MCP_TEST_TOKEN";
let running: RunningHttpMcpServer | undefined;
const tempRoots: string[] = [];

afterEach(async () => {
  if (running) {
    await running.close();
    running = undefined;
  }
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  delete process.env[TOKEN_ENV];
});

describe("streamable HTTP MCP server", () => {
  it("rejects missing bearer token", async () => {
    running = await startServer();

    const response = await fetch(running.url, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(initializeRequest())
    });

    expect(response.status).toBe(401);
  });

  it("rejects invalid bearer token", async () => {
    running = await startServer();

    const response = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer wrong"
      },
      body: JSON.stringify(initializeRequest())
    });

    expect(response.status).toBe(401);
  });

  it("rejects bad Origin before handling MCP", async () => {
    running = await startServer();

    const response = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token",
        origin: "https://evil.example"
      },
      body: JSON.stringify(initializeRequest())
    });

    expect(response.status).toBe(403);
  });

  it("rejects bad Host before handling MCP", async () => {
    running = await startServer();

    const response = await postJsonWithHeaders(running.url, {
      ...jsonHeaders(),
      authorization: "Bearer test-token",
      host: "evil.example"
    }, initializeRequest());

    expect(response.status).toBe(403);
  });

  it("returns a JSON-RPC parse error for malformed JSON", async () => {
    running = await startServer();

    const response = await fetch(running.url, {
      method: "POST",
      headers: { ...jsonHeaders(), authorization: "Bearer test-token" },
      body: "{"
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700 }
    });
  });

  it("returns an HTTP response when the JSON body exceeds the size limit", async () => {
    running = await startServer();

    const response = await fetch(running.url, {
      method: "POST",
      headers: { ...jsonHeaders(), authorization: "Bearer test-token" },
      body: JSON.stringify({ data: "a".repeat(1024 * 1024) })
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      error: { message: "Request body exceeds size limit." }
    });
  });

  it("rejects new sessions after reaching the configured session cap", async () => {
    running = await startServer({ server: { maxSessions: 1 } });

    const firstInit = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token",
        origin: "https://chatgpt.com"
      },
      body: JSON.stringify(initializeRequest())
    });
    expect(firstInit.status).toBe(200);

    const secondInit = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token",
        origin: "https://chatgpt.com"
      },
      body: JSON.stringify(initializeRequest())
    });

    expect(secondInit.status).toBe(429);
  });

  it("expires idle MCP sessions", async () => {
    running = await startServer({ server: { sessionTtlMs: 5 } });

    const initResponse = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token",
        origin: "https://chatgpt.com"
      },
      body: JSON.stringify(initializeRequest())
    });
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    await sleep(20);

    const listResponse = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token",
        origin: "https://chatgpt.com",
        "mcp-session-id": sessionId ?? ""
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {}
      })
    });

    expect(listResponse.status).toBe(404);
  });

  it("omits audit tail from the HTTP tool list when audit is disabled", async () => {
    running = await startServer();

    const initResponse = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token",
        origin: "https://chatgpt.com"
      },
      body: JSON.stringify(initializeRequest())
    });
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    const listResponse = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token",
        origin: "https://chatgpt.com",
        "mcp-session-id": sessionId ?? ""
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {}
      })
    });
    expect(listResponse.status).toBe(200);
    const listBody = await readMcpResponse(listResponse) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listBody.result.tools.map((tool) => tool.name).sort();

    expect(toolNames).toEqual(REGISTERED_TOOL_NAMES.filter((name) => name !== "audit_log_tail").sort());
    expect(toolNames.some((name) => /shell|host_exec|write|edit|docker/.test(name))).toBe(false);
  });

  it("supports stateless POST requests in auto sessionMode and returns text payload for read_file", async () => {
    running = await startServer({
      server: {
        sessionMode: "auto",
        toolResultMode: "text-and-structured",
        allowedOrigins: ["https://gemini.google.com"]
      }
    });
    const rootDir = tempRoots[tempRoots.length - 1];
    await fs.writeFile(path.join(rootDir, "hello.txt"), "hello from repo bridge", "utf8");

    const callResponse = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token",
        origin: "https://gemini.google.com"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "read_file",
          arguments: { path: "hello.txt" }
        }
      })
    });

    expect(callResponse.status).toBe(200);
    const body = await readMcpResponse(callResponse) as {
      result: {
        content: Array<{ type: string; text: string }>;
        structuredContent: { data: { content: string } };
      };
    };
    expect(body.result.content[0].text).toContain("hello from repo bridge");
    expect(body.result.structuredContent.data.content).toBe("hello from repo bridge");
  });

  it("enforces strict session requirement in stateful sessionMode and rejects GET in stateless mode", async () => {
    running = await startServer({ server: { sessionMode: "stateful" } });
    const noSessionResp = await fetch(running.url, {
      method: "POST",
      headers: {
        ...jsonHeaders(),
        authorization: "Bearer test-token"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })
    });
    expect(noSessionResp.status).toBe(400);

    await running.close();
    running = await startServer({ server: { sessionMode: "stateless" } });
    const getResp = await fetch(running.url, {
      method: "GET",
      headers: { authorization: "Bearer test-token" }
    });
    expect(getResp.status).toBe(405);
  });
});

async function startServer(overrides: Parameters<typeof testConfig>[1] = {}): Promise<RunningHttpMcpServer> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-http-")));
  tempRoots.push(root);
  process.env[TOKEN_ENV] = "test-token";
  return startHttpMcpServer(testConfig(root, {
    ...overrides,
    server: {
      transport: "streamable-http",
      port: 0,
      authTokenEnv: TOKEN_ENV,
      allowedOrigins: ["https://chatgpt.com"],
      allowedHosts: ["127.0.0.1"],
      ...overrides.server
    },
    audit: { enabled: false, ...overrides.audit }
  }));
}

function jsonHeaders(): Record<string, string> {
  return {
    accept: "application/json, text/event-stream",
    "content-type": "application/json"
  };
}

function initializeRequest(): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: {
        name: "secure-mcp-runtime-test",
        version: "0.0.0"
      }
    }
  };
}

async function readMcpResponse(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return response.json();
  }
  const text = await response.text();
  const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data: "));
  if (!dataLine) {
    throw new Error(`No SSE data line found: ${text}`);
  }
  return JSON.parse(dataLine.slice("data: ".length));
}

async function postJsonWithHeaders(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>
): Promise<{ status: number }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = http.request({
      method: "POST",
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      headers
    }, (response) => {
      response.resume();
      response.on("end", () => resolve({ status: response.statusCode ?? 0 }));
    });
    request.on("error", reject);
    request.end(JSON.stringify(body));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
