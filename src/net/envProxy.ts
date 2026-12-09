// Environment-aware HTTP/HTTPS proxy support for outbound Worker Relay requests
// and WebSocket connections. Node 22.18's built-in fetch() and `ws` do not
// automatically honor HTTP_PROXY / HTTPS_PROXY, which breaks outbound Worker
// access in proxied networks. This zero-dependency helper routes non-loopback
// outbound traffic through standard env proxies while always keeping loopback
// and NO_PROXY targets direct.

import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { Readable, type Duplex } from "node:stream";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PROXY_CONNECT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized.startsWith("127.") ||
    normalized.endsWith(".localhost")
  );
}

function defaultPortForProtocol(protocol: string): string {
  if (protocol === "https:" || protocol === "wss:") return "443";
  return "80";
}

function formatAuthority(host: string, port: number): string {
  const cleanHost = host.replace(/^\[|\]$/g, "");
  return cleanHost.includes(":") ? `[${cleanHost}]:${port}` : `${cleanHost}:${port}`;
}

export function shouldBypassProxy(targetUrl: URL, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isLoopbackHost(targetUrl.hostname)) {
    return true;
  }
  const rawNoProxy = env.NO_PROXY ?? env.no_proxy ?? "";
  if (!rawNoProxy.trim()) {
    return false;
  }
  const targetHost = targetUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const targetPort = targetUrl.port || defaultPortForProtocol(targetUrl.protocol);

  for (const rawEntry of rawNoProxy.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;

    let entryHost = entry;
    let entryPort: string | undefined;
    if (entry.startsWith("[")) {
      const endBracket = entry.indexOf("]");
      if (endBracket > 0) {
        entryHost = entry.slice(1, endBracket);
        const rest = entry.slice(endBracket + 1);
        if (rest.startsWith(":")) entryPort = rest.slice(1);
      }
    } else {
      const colonIdx = entry.lastIndexOf(":");
      if (colonIdx > 0 && entry.indexOf(":") === colonIdx) {
        entryHost = entry.slice(0, colonIdx);
        entryPort = entry.slice(colonIdx + 1);
      }
    }

    if (entryPort && entryPort !== targetPort) continue;
    if (entryHost.startsWith(".")) {
      const suffix = entryHost.slice(1);
      if (targetHost === suffix || targetHost.endsWith(entryHost)) return true;
    } else if (targetHost === entryHost || targetHost.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

export type DetectedLocalProxy = {
  detected: boolean;
  proxyUrl?: string;
  source?: "env" | "windows-system" | "macos-system";
};

export function normalizeRelayProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Proxy URL cannot be empty.");
  }
  if (/[\r\n\0\s]/.test(trimmed)) {
    throw new Error("Proxy URL must not contain whitespace or control characters.");
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid proxy URL: ${raw}. Expected e.g. http://127.0.0.1:7890`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported proxy protocol "${parsed.protocol}". Use an HTTP/HTTPS proxy URL (e.g. http://127.0.0.1:7890 or http://127.0.0.1:7897).`
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid proxy URL: ${raw}`);
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("Proxy URL must not contain a path, query, or fragment (e.g. http://127.0.0.1:7890).");
  }
  return parsed.toString().replace(/\/$/, "");
}

export function proxyEnvOverride(
  proxyUrl: string | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const trimmed = proxyUrl?.trim();
  if (!trimmed) return baseEnv;
  const normalized = normalizeRelayProxyUrl(trimmed);
  return {
    ...baseEnv,
    HTTP_PROXY: normalized,
    HTTPS_PROXY: normalized,
    http_proxy: normalized,
    https_proxy: normalized
  };
}

export function parseWindowsProxyServer(rawProxyServer: string): string | undefined {
  const trimmed = rawProxyServer.trim();
  if (!trimmed) return undefined;
  const entries = trimmed.split(";").map((part) => part.trim()).filter(Boolean);
  let fallback: string | undefined;
  let httpCandidate: string | undefined;
  let httpsCandidate: string | undefined;
  for (const entry of entries) {
    const eqIndex = entry.indexOf("=");
    if (eqIndex < 0) {
      fallback ??= entry;
      continue;
    }
    const scheme = entry.slice(0, eqIndex).trim().toLowerCase();
    const target = entry.slice(eqIndex + 1).trim();
    if (!target) continue;
    if (scheme === "https") httpsCandidate = target;
    else if (scheme === "http") httpCandidate = target;
  }
  const chosen = httpsCandidate ?? httpCandidate ?? fallback;
  if (!chosen) return undefined;
  try {
    return normalizeRelayProxyUrl(chosen);
  } catch {
    return undefined;
  }
}

export async function detectLocalSystemProxy(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<DetectedLocalProxy> {
  for (const candidate of [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy]) {
    if (!candidate?.trim()) continue;
    try {
      return {
        detected: true,
        proxyUrl: normalizeRelayProxyUrl(candidate),
        source: "env"
      };
    } catch {
      // Ignore malformed env vars and continue checking.
    }
  }

  if (platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "reg.exe",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        { timeout: 3000, windowsHide: true }
      );
      const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im.exec(stdout);
      const enabled = enableMatch ? Number(enableMatch[1]) === 1 : false;
      if (!enabled) return { detected: false };
      const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/im.exec(stdout);
      const proxyUrl = serverMatch ? parseWindowsProxyServer(serverMatch[1]) : undefined;
      return proxyUrl ? { detected: true, proxyUrl, source: "windows-system" } : { detected: false };
    } catch {
      return { detected: false };
    }
  }

  if (platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("scutil", ["--proxy"], { timeout: 3000 });
      const readField = (key: string) => new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m").exec(stdout)?.[1]?.trim();
      for (const [enableKey, hostKey, portKey] of [
        ["HTTPSEnable", "HTTPSProxy", "HTTPSPort"],
        ["HTTPEnable", "HTTPProxy", "HTTPPort"]
      ] as const) {
        if (readField(enableKey) === "1") {
          const host = readField(hostKey);
          const port = readField(portKey);
          if (host && port) {
            return {
              detected: true,
              proxyUrl: normalizeRelayProxyUrl(`http://${host}:${port}`),
              source: "macos-system"
            };
          }
        }
      }
    } catch {
      return { detected: false };
    }
  }

  return { detected: false };
}

export function resolveEnvProxyUrl(targetUrl: URL, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  if (shouldBypassProxy(targetUrl, env)) {
    return undefined;
  }
  const isSecure = targetUrl.protocol === "https:" || targetUrl.protocol === "wss:";
  const rawCandidates = isSecure
    ? [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]
    : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];

  for (const raw of rawCandidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
      const parsed = new URL(normalized);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed;
      }
    } catch {
      // Ignore malformed proxy env vars rather than crashing.
    }
  }
  return undefined;
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

class HttpConnectProxyAgent extends https.Agent {
  private readonly proxyUrl: URL;
  private readonly secureTarget: boolean;

  constructor(proxyUrl: URL, secureTarget: boolean, private readonly signal?: AbortSignal | null) {
    super({ keepAlive: false });
    this.proxyUrl = proxyUrl;
    this.secureTarget = secureTarget;
  }

  // Node's http.Agent invokes createConnection(options, callback) for every new
  // outbound request (including `ws` WebSocket upgrades).
  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void
  ): Duplex | null | undefined {
    const done = callback ?? (() => undefined);
    const rawHost = String(options.host ?? options.hostname ?? "");
    const targetHost = rawHost.replace(/^\[|\]$/g, "");
    const targetPort = Number(options.port || (this.secureTarget ? 443 : 80));
    const authority = formatAuthority(targetHost, targetPort);

    const proxyHost = this.proxyUrl.hostname.replace(/^\[|\]$/g, "");
    const proxyPort = Number(this.proxyUrl.port || (this.proxyUrl.protocol === "https:" ? 443 : 80));
    const proxyHeaders: Record<string, string> = {
      Host: authority
    };
    const proxyAuth = buildProxyAuthHeader(this.proxyUrl);
    if (proxyAuth) {
      proxyHeaders["Proxy-Authorization"] = proxyAuth;
    }

    let settled = false;
    const finish = (err: Error | null, socket?: Duplex): void => {
      if (settled) return;
      settled = true;
      done(err, socket as Duplex);
    };

    const transport = this.proxyUrl.protocol === "https:" ? https : http;
    const proxyReq = transport.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers: proxyHeaders,
      signal: this.signal ?? undefined,
      ...(this.proxyUrl.protocol === "https:" ? { rejectUnauthorized: true } : {})
    });

    proxyReq.setTimeout(PROXY_CONNECT_TIMEOUT_MS, () => {
      proxyReq.destroy(
        new Error(`Timed out connecting to ${authority} via proxy ${this.proxyUrl.origin}.`)
      );
    });

    proxyReq.once("connect", (res, socket, head) => {
      proxyReq.setTimeout(0);
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(
          new Error(
            `Proxy ${this.proxyUrl.origin} rejected CONNECT ${authority} with HTTP ${res.statusCode ?? "unknown"}.`
          )
        );
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      if (!this.secureTarget) {
        finish(null, socket);
        return;
      }
      const servername = options.servername ?? (net.isIP(targetHost) ? undefined : targetHost);
      const tlsSocket = tls.connect({
        socket,
        servername,
        rejectUnauthorized: true,
        ALPNProtocols: ["http/1.1"]
      });
      finish(null, tlsSocket);
    });

    proxyReq.once("error", (error) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });

    proxyReq.end();
    return undefined;
  }
}

export function createProxyWebSocketAgent(
  targetUrlInput: string | URL,
  env: NodeJS.ProcessEnv = process.env
): http.Agent | undefined {
  const targetUrl = typeof targetUrlInput === "string" ? new URL(targetUrlInput) : targetUrlInput;
  const proxyUrl = resolveEnvProxyUrl(targetUrl, env);
  if (!proxyUrl) return undefined;
  const secureTarget = targetUrl.protocol === "wss:" || targetUrl.protocol === "https:";
  return new HttpConnectProxyAgent(proxyUrl, secureTarget);
}

async function normalizeRequestBody(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  const arrayBuffer = await new Response(body).arrayBuffer();
  return Buffer.from(arrayBuffer);
}

function sendViaProxyOnce(
  targetUrl: URL,
  proxyUrl: URL,
  method: string,
  headers: Headers,
  bodyBuffer: Buffer | undefined,
  signal?: AbortSignal | null
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted."));
      return;
    }

    const outgoingHeaders: Record<string, string> = {};
    headers.forEach((value, key) => {
      outgoingHeaders[key] = value;
    });
    if (bodyBuffer && !headers.has("content-length")) {
      outgoingHeaders["content-length"] = String(bodyBuffer.byteLength);
    }

    const isSecureTarget = targetUrl.protocol === "https:";
    let req: http.ClientRequest;

    if (isSecureTarget) {
      const agent = new HttpConnectProxyAgent(proxyUrl, true, signal);
      req = https.request(
        {
          protocol: "https:",
          hostname: targetUrl.hostname.replace(/^\[|\]$/g, ""),
          port: targetUrl.port ? Number(targetUrl.port) : 443,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          headers: outgoingHeaders,
          agent
        },
        handleIncomingResponse
      );
    } else {
      const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, "");
      const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80));
      const proxyAuth = buildProxyAuthHeader(proxyUrl);
      if (proxyAuth) {
        outgoingHeaders["proxy-authorization"] = proxyAuth;
      }
      if (!headers.has("host")) {
        outgoingHeaders.host = targetUrl.host;
      }
      const transport = proxyUrl.protocol === "https:" ? https : http;
      req = transport.request(
        {
          host: proxyHost,
          port: proxyPort,
          method,
          path: targetUrl.toString(),
          headers: outgoingHeaders,
          ...(proxyUrl.protocol === "https:" ? { rejectUnauthorized: true } : {})
        },
        handleIncomingResponse
      );
    }

    let settled = false;
    const cleanupAbort = (): void => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      const abortErr = signal?.reason instanceof Error ? signal.reason : new Error("Request aborted.");
      req.destroy(abortErr);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    function handleIncomingResponse(res: http.IncomingMessage): void {
      res.once("end", cleanupAbort);
      res.once("close", cleanupAbort);
      try {
        const status = res.statusCode ?? 502;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else {
            responseHeaders.append(key, value);
          }
        }
        // Node's adapter returns a native Web stream; Node and DOM .d.ts files
        // declare different BYOB signatures for that same runtime type.
        const stream = method === "HEAD" || NULL_BODY_STATUSES.has(status) ? null : Readable.toWeb(res, {
          strategy: {
            highWaterMark: res.readableHighWaterMark,
            size: (chunk: Uint8Array) => chunk.byteLength
          }
        }) as unknown as ReadableStream<Uint8Array>;
        const response = new Response(stream, { status, statusText: res.statusMessage ?? "", headers: responseHeaders });
        if (!stream) {
          res.on("error", () => undefined);
          res.resume();
        }
        settled = true;
        resolve(response);
      } catch (error) {
        settled = true;
        res.destroy();
        reject(error);
      }
    }

    req.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    });

    if (bodyBuffer) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

export async function proxyAwareFetch(
  input: string | URL | Request,
  init?: RequestInit,
  env: NodeJS.ProcessEnv = process.env
): Promise<Response> {
  const initialUrl =
    typeof input === "string"
      ? new URL(input)
      : input instanceof URL
        ? input
        : new URL(input.url);

  const initialProxy = resolveEnvProxyUrl(initialUrl, env);
  if (!initialProxy) {
    return fetch(input, init);
  }

  let currentUrl = initialUrl;
  let method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const baseHeaders = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => baseHeaders.set(key, value));
  }
  let bodyBuffer = await normalizeRequestBody(
    init?.body !== undefined ? init.body : input instanceof Request ? input.body : undefined
  );
  const redirectMode = init?.redirect ?? "follow";
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const proxyUrl = resolveEnvProxyUrl(currentUrl, env);
    const response = proxyUrl
      ? await sendViaProxyOnce(currentUrl, proxyUrl, method, baseHeaders, bodyBuffer, signal)
      : await fetch(currentUrl, {
          method,
          headers: baseHeaders,
          body: bodyBuffer ? (new Uint8Array(bodyBuffer) as BodyInit) : undefined,
          redirect: "manual",
          signal
        });

    const location = response.headers.get("location");
    const isRedirect = response.status >= 300 && response.status < 400 && Boolean(location);
    if (!isRedirect || redirectMode === "manual") {
      return response;
    }
    void response.body?.cancel().catch(() => undefined);
    if (redirectMode === "error") {
      throw new TypeError(`Unexpected redirect (${response.status}) for ${currentUrl.toString()}`);
    }
    if (hop === MAX_REDIRECTS) {
      throw new TypeError(`Too many redirects for ${initialUrl.toString()}`);
    }

    const nextUrl = new URL(location!, currentUrl);
    if (nextUrl.origin !== currentUrl.origin) {
      baseHeaders.delete("authorization");
      baseHeaders.delete("cookie");
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      bodyBuffer = undefined;
      baseHeaders.delete("content-length");
      baseHeaders.delete("content-type");
    }
    currentUrl = nextUrl;
  }

  throw new TypeError(`Too many redirects for ${initialUrl.toString()}`);
}

export function formatNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    const detail = code ? `${code}: ${cause.message}` : cause.message;
    return `${error.message} (${detail})`;
  }
  return error.message;
}
