#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ALLOWED_STUDIO_ENV_KEYS,
  REPO_ROOT,
  defaultStudioEnvPath,
  isSupportedNodeVersion,
  loadPrivateStudioEnv,
  parseStudioEnvText,
  resolveNpmInvocation
} from "./start_studio.mjs";

export const RELAY_DIR = path.join(REPO_ROOT, "relay");
export const RELAY_CONSOLE_DIR = path.join(RELAY_DIR, "console");
export const REQUIRED_RELAY_SECRETS = ["RELAY_ADMIN_TOKEN", "RELAY_ADMIN_PASSWORD"];

const MAX_ENV_FILE_BYTES = 16 * 1024;
const WORKERS_DEV_URL_PATTERN = /https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.workers\.dev\b/gi;
const ANY_HTTPS_ORIGIN_PATTERN = /https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d+)?\b/gi;

export function parseRelayDeployArgs(rawArgs) {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : [...rawArgs];
  const options = {
    help: false,
    checkOnly: false,
    install: false,
    noSecrets: false,
    rotateSecrets: false,
    disableConsole: false,
    saveStudioEnv: false,
    yes: false,
    name: undefined,
    publicOrigin: undefined,
    proxy: undefined,
    envFile: undefined
  };

  const readValue = (flag, inlineValue, index) => {
    const value = inlineValue !== undefined ? inlineValue : args[index + 1];
    if (!value || (inlineValue === undefined && value.startsWith("-"))) {
      throw new Error(`${flag} requires a value.`);
    }
    return { value, consumedNext: inlineValue === undefined };
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--check-only") {
      options.checkOnly = true;
    } else if (arg === "--install") {
      options.install = true;
    } else if (arg === "--no-secrets") {
      options.noSecrets = true;
    } else if (arg === "--rotate-secrets") {
      options.rotateSecrets = true;
    } else if (arg === "--disable-console") {
      options.disableConsole = true;
    } else if (arg === "--save-studio-env") {
      options.saveStudioEnv = true;
    } else if (arg === "--yes" || arg === "-y") {
      options.yes = true;
    } else if (arg === "--name" || arg.startsWith("--name=")) {
      const inline = arg.startsWith("--name=") ? arg.slice("--name=".length) : undefined;
      const { value, consumedNext } = readValue("--name", inline, i);
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(value)) {
        throw new Error(`Invalid Worker name: ${value}`);
      }
      options.name = value;
      if (consumedNext) i += 1;
    } else if (arg === "--public-origin" || arg.startsWith("--public-origin=")) {
      const inline = arg.startsWith("--public-origin=") ? arg.slice("--public-origin=".length) : undefined;
      const { value, consumedNext } = readValue("--public-origin", inline, i);
      options.publicOrigin = normalizeHttpsOrigin(value, "--public-origin");
      if (consumedNext) i += 1;
    } else if (arg === "--proxy" || arg.startsWith("--proxy=")) {
      const inline = arg.startsWith("--proxy=") ? arg.slice("--proxy=".length) : undefined;
      const { value, consumedNext } = readValue("--proxy", inline, i);
      options.proxy = normalizeProxyUrl(value);
      if (consumedNext) i += 1;
    } else if (arg === "--env-file" || arg.startsWith("--env-file=")) {
      const inline = arg.startsWith("--env-file=") ? arg.slice("--env-file=".length) : undefined;
      const { value, consumedNext } = readValue("--env-file", inline, i);
      options.envFile = value;
      if (consumedNext) i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help to see supported flags.`);
    }
  }

  if (options.noSecrets && options.rotateSecrets) {
    throw new Error("--no-secrets and --rotate-secrets cannot be used together.");
  }
  return options;
}

export function normalizeHttpsOrigin(raw, label = "URL") {
  let parsed;
  try {
    parsed = new URL(String(raw).trim());
  } catch {
    throw new Error(`${label} must be a valid https:// origin URL.`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error(`${label} must use https:// without embedded credentials.`);
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error(`${label} must be an origin only (no path, query, or fragment), e.g. https://mcp-repobridge-relay.your-name.workers.dev`);
  }
  return parsed.origin;
}

export function normalizeProxyUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw).trim());
  } catch {
    throw new Error(`--proxy must be a valid http(s):// URL (e.g. http://127.0.0.1:7890).`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--proxy must use http:// or https://.`);
  }
  return parsed.toString().replace(/\/$/, "");
}

export function extractDeployedWorkerUrl(outputText) {
  const text = String(outputText ?? "");
  const workersMatches = text.match(WORKERS_DEV_URL_PATTERN);
  if (workersMatches && workersMatches.length > 0) {
    return new URL(workersMatches[workersMatches.length - 1]).origin;
  }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!/(?:published|deployed|https:\/\/)/i.test(line)) continue;
    const matches = line.match(ANY_HTTPS_ORIGIN_PATTERN);
    if (!matches) continue;
    for (const candidate of matches) {
      const origin = new URL(candidate).origin;
      if (!/cloudflare\.com$/i.test(new URL(origin).hostname)) {
        return origin;
      }
    }
  }
  return undefined;
}

export function parseWranglerSecretList(stdoutText) {
  const text = String(stdoutText ?? "").trim();
  if (!text) return new Set();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  const slice = start >= 0 && end > start ? text.slice(start, end + 1) : text;
  let parsed;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  const names = new Set();
  for (const item of parsed) {
    if (item && typeof item === "object" && typeof item.name === "string" && item.name.trim()) {
      names.add(item.name.trim());
    }
  }
  return names;
}

export function generateStrongSecret(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

export function buildWranglerDeployArgs(options) {
  const args = ["deploy"];
  if (options.name) {
    args.push("--name", options.name);
  }
  if (options.publicOrigin) {
    args.push("--var", `RELAY_PUBLIC_ORIGIN:${options.publicOrigin}`);
  }
  if (options.disableConsole) {
    args.push("--var", "RELAY_DISABLE_CONSOLE:true");
  }
  return args;
}

function normalizedOriginKey(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

export function mergeStudioEnvContent(existingContent, updates) {
  const existing = existingContent ? parseStudioEnvText(existingContent).values : {};
  const merged = { ...existing };

  const previousBaseUrl = existing.RELAY_BASE_URL;
  const nextBaseUrl = typeof updates.RELAY_BASE_URL === "string" ? updates.RELAY_BASE_URL.trim() : "";
  const nextAdminToken = typeof updates.RELAY_ADMIN_TOKEN === "string" ? updates.RELAY_ADMIN_TOKEN.trim() : "";
  if (
    previousBaseUrl &&
    nextBaseUrl &&
    normalizedOriginKey(previousBaseUrl) !== normalizedOriginKey(nextBaseUrl) &&
    !nextAdminToken
  ) {
    // Switching to a different Worker origin without a matching token must clear the previous Worker's admin token.
    delete merged.RELAY_ADMIN_TOKEN;
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!ALLOWED_STUDIO_ENV_KEYS.has(key)) continue;
    if (typeof value === "string" && value.trim()) {
      if (/[\r\n\0]/.test(value)) {
        throw new Error(`Refusing to write newline or NUL character into studio.env for ${key}.`);
      }
      merged[key] = value.trim();
    }
  }

  const orderedKeys = [
    "RELAY_BASE_URL",
    "RELAY_ADMIN_TOKEN",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "MCP_REPOBRIDGE_STATE_DIR"
  ];
  const lines = [
    "# Private MCP RepoBridge Studio environment (auto-loaded by `npm run up` / `start.*`)",
    "# Never commit this file or store RELAY_ADMIN_PASSWORD here."
  ];
  for (const key of orderedKeys) {
    if (Object.hasOwn(merged, key)) {
      lines.push(`${key}=${JSON.stringify(merged[key])}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function savePrivateStudioEnv(
  envFilePath,
  updates,
  safeFileModulePath = path.join(REPO_ROOT, "dist", "utils", "safeFile.js")
) {
  const resolvedPath = path.resolve(envFilePath);
  const dirPath = path.dirname(resolvedPath);
  let existingText = "";

  if (fsSync.existsSync(safeFileModulePath)) {
    const safeFile = await import(pathToFileURL(safeFileModulePath).href);
    await safeFile.ensureSafeDirectory(dirPath, { privateOwner: true });
    if (fsSync.existsSync(resolvedPath)) {
      const readHandle = await safeFile.openRegularFile(resolvedPath, { privateOwner: true, singleLink: true });
      try {
        const bytes = await safeFile.readBoundedFile(readHandle, MAX_ENV_FILE_BYTES + 1);
        if (bytes.length > MAX_ENV_FILE_BYTES) {
          throw new Error(`Private studio env file exceeds ${MAX_ENV_FILE_BYTES} bytes: ${resolvedPath}`);
        }
        existingText = bytes.toString("utf8");
      } finally {
        await readHandle.close();
      }
    }
    const nextContent = mergeStudioEnvContent(existingText, updates);
    const flags = fsSync.constants.O_CREAT | fsSync.constants.O_WRONLY | fsSync.constants.O_TRUNC;
    const writeHandle = await safeFile.openRegularFile(resolvedPath, {
      flags,
      mode: 0o600,
      privateOwner: true,
      singleLink: true
    });
    try {
      await writeHandle.writeFile(nextContent, "utf8");
    } finally {
      await writeHandle.close();
    }
    return { path: resolvedPath, saved: true };
  }

  if (process.platform === "win32") {
    throw new Error(
      "Cannot enforce private Windows ACL on studio.env before `npm run build` has generated dist/utils/safeFile.js. Run `npm run build` first or create studio.env manually."
    );
  }

  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (fsSync.existsSync(resolvedPath)) {
    const stat = await fs.lstat(resolvedPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to write non-regular file: ${resolvedPath}`);
    }
    existingText = await fs.readFile(resolvedPath, "utf8");
  }
  const nextContent = mergeStudioEnvContent(existingText, updates);
  await fs.writeFile(resolvedPath, nextContent, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(resolvedPath, 0o600);
  return { path: resolvedPath, saved: true };
}

export function resolveWranglerBin(relayDir = RELAY_DIR) {
  return path.join(relayDir, "node_modules", "wrangler", "bin", "wrangler.js");
}

function logStep(message) {
  process.stdout.write(`[RelayDeploy] ${message}\n`);
}

function printUsage() {
  process.stdout.write(`
MCP RepoBridge — Cloudflare Worker Relay 一键部署与密钥引导脚本

Usage:
  npm run relay:deploy [-- <options>]
  node -- scripts/deploy_relay.mjs [options]

Options:
  --check-only              只检查 Node、relay/ 依赖和 Cloudflare 登录状态，不部署也不改密钥
  --install                 强制重新在 relay/ 与 relay/console/ 执行 npm ci
  --no-secrets              仅重新编译控制台并部署 Worker，跳过密钥检查与写入（日常更新推荐）
  --rotate-secrets          强制重新生成或重置 RELAY_ADMIN_TOKEN 与 RELAY_ADMIN_PASSWORD
  --name <worker-name>      指定自定义 Worker 名称（默认读取 relay/wrangler.toml）
  --public-origin <https>   通过 --var 固定 RELAY_PUBLIC_ORIGIN（如自定义域名）
  --disable-console         通过 --var 关闭公网浏览器控制台（不影响 Studio 配对与 OAuth 同意页）
  --proxy <http(s)://...>   为 Wrangler 指定代理（如 http://127.0.0.1:7890）
  --save-studio-env         将 RELAY_BASE_URL 与 RELAY_ADMIN_TOKEN 写入私有 ~/.mcp-repobridge/studio.env
  --env-file <path>         指定自定义私有 studio.env 路径（默认 ~/.mcp-repobridge/studio.env）
  --yes, -y                 非交互模式（缺失密钥时自动生成 32 字节强随机密钥）
  --help, -h                显示此帮助信息

Credentials reminder:
  - RELAY_ADMIN_TOKEN    Worker 级共用；给 Studio 首次配对 / CLI 调管理 API 使用
  - RELAY_ADMIN_PASSWORD Worker 级共用；给人在浏览器输入（Gemini OAuth 同意页 / Relay 控制台登录）
`);
}

function sanitizedNpmEnv(baseEnv) {
  return Object.fromEntries(
    Object.entries(baseEnv).filter(([key]) => {
      const upper = key.toUpperCase();
      return upper !== "RELAY_ADMIN_TOKEN" && upper !== "RELAY_ADMIN_PASSWORD";
    })
  );
}

function runSubprocess(command, args, { cwd = RELAY_DIR, env = process.env, capture = false, stream = true, stdinText } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: [stdinText !== undefined ? "pipe" : "inherit", capture ? "pipe" : "inherit", capture ? "pipe" : "inherit"]
    });
    let stdout = "";
    let stderr = "";
    if (capture) {
      child.stdout?.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stdout += text;
        if (stream) process.stdout.write(text);
      });
      child.stderr?.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stderr += text;
        if (stream) process.stderr.write(text);
      });
    }
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`Process terminated by signal ${signal}`));
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (stdinText !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(stdinText);
    }
  });
}

async function runNpmInRelay(args, stepLabel, env) {
  logStep(stepLabel);
  const { command, prefixArgs } = resolveNpmInvocation();
  const result = await runSubprocess(command, [...prefixArgs, ...args], {
    cwd: RELAY_DIR,
    env: sanitizedNpmEnv(env)
  });
  if (result.code !== 0) {
    throw Object.assign(new Error(`npm ${args.join(" ")} failed with exit code ${result.code}`), { exitCode: result.code });
  }
}

async function runWrangler(wranglerArgs, opts = {}) {
  const wranglerBin = resolveWranglerBin();
  if (!fsSync.existsSync(wranglerBin)) {
    throw new Error("relay/node_modules/wrangler is not installed. Run without --check-only or run `npm ci` inside relay/.");
  }
  return runSubprocess(process.execPath, [wranglerBin, ...wranglerArgs], {
    cwd: RELAY_DIR,
    ...opts
  });
}

function hasRelayDependencies() {
  return fsSync.existsSync(resolveWranglerBin()) && fsSync.existsSync(path.join(RELAY_DIR, "node_modules", "zod", "package.json"));
}

function hasConsoleDependencies() {
  return fsSync.existsSync(path.join(RELAY_CONSOLE_DIR, "node_modules", "vite", "package.json"));
}

async function resolveWorkingEnv(options) {
  const env = { ...process.env };
  const envPath = options.envFile ? path.resolve(options.envFile) : defaultStudioEnvPath();

  if (options.proxy) {
    env.HTTP_PROXY = options.proxy;
    env.HTTPS_PROXY = options.proxy;
    logStep(`Using proxy from --proxy: ${options.proxy}`);
    return { env, envPath, loadedStudioEnv: {} };
  }

  let loadedStudioEnv = {};
  if (fsSync.existsSync(envPath)) {
    const safeFileModule = path.join(REPO_ROOT, "dist", "utils", "safeFile.js");
    if (fsSync.existsSync(safeFileModule)) {
      try {
        const loaded = await loadPrivateStudioEnv(envPath, env, safeFileModule);
        loadedStudioEnv = loaded.env;
        for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) {
          if (loaded.env[key] && !env[key]) {
            env[key] = loaded.env[key];
          }
        }
        if (loaded.env.HTTP_PROXY || loaded.env.HTTPS_PROXY) {
          logStep(`Loaded proxy settings from ${envPath}`);
        }
      } catch (error) {
        if (options.envFile) throw error;
      }
    }
  }
  return { env, envPath, loadedStudioEnv };
}

async function checkCloudflareLogin(env) {
  const res = await runWrangler(["whoami", "--json"], { env, capture: true, stream: false });
  if (res.code !== 0) {
    return { loggedIn: false, output: `${res.stdout}\n${res.stderr}`.trim() };
  }
  try {
    const jsonStart = res.stdout.indexOf("{");
    const parsed = jsonStart >= 0 ? JSON.parse(res.stdout.slice(jsonStart)) : {};
    const email = typeof parsed.email === "string" ? parsed.email : undefined;
    const account = Array.isArray(parsed.accounts) && parsed.accounts[0]?.name ? parsed.accounts[0].name : undefined;
    return { loggedIn: true, email, account };
  } catch {
    return { loggedIn: true };
  }
}

async function listRemoteSecrets(options, env) {
  const args = ["secret", "list", "--format", "json"];
  if (options.name) args.push("--name", options.name);
  const res = await runWrangler(args, { env, capture: true, stream: false });
  if (res.code !== 0) {
    throw new Error(`Failed to list Worker secrets: ${(res.stderr || res.stdout).trim() || `exit code ${res.code}`}`);
  }
  return parseWranglerSecretList(res.stdout);
}

async function putRemoteSecret(name, value, options, env) {
  const args = ["secret", "put", name];
  if (options.name) args.push("--name", options.name);
  const res = await runWrangler(args, {
    env,
    capture: true,
    stream: false,
    stdinText: `${value}\n`
  });
  if (res.code !== 0) {
    throw new Error(`Failed to set Worker secret ${name}: ${(res.stderr || res.stdout).trim() || `exit code ${res.code}`}`);
  }
}

async function resolveSecretValue(secretName, { interactive, otherSecret, rl }) {
  if (!interactive) {
    let generated = generateStrongSecret(32);
    while (otherSecret && generated === otherSecret) {
      generated = generateStrongSecret(32);
    }
    return { value: generated, generated: true };
  }

  const purpose =
    secretName === "RELAY_ADMIN_TOKEN"
      ? "Worker 级管理员 Token（填在 Studio 首次配对表单中）"
      : "Worker 级浏览器授权密码（在 Gemini OAuth 同意页 / 控制台登录时输入，必须与 Token 不同）";
  process.stdout.write(`\n需要设置 ${secretName} — ${purpose}\n`);
  while (true) {
    const answer = (await rl.question(`直接回车自动生成强随机密钥，或粘贴自定义值 [${secretName}]: `)).trim();
    if (!answer) {
      let generated = generateStrongSecret(32);
      while (otherSecret && generated === otherSecret) {
        generated = generateStrongSecret(32);
      }
      return { value: generated, generated: true };
    }
    if (/[\r\n\0\s]/.test(answer)) {
      process.stdout.write("  密钥不能包含空白或换行字符，请重新输入。\n");
      continue;
    }
    if (answer.length < 16) {
      process.stdout.write("  建议使用至少 16 位强随机密钥（或直接回车自动生成 43 位随机值）。\n");
      continue;
    }
    if (otherSecret && answer === otherSecret) {
      process.stdout.write("  RELAY_ADMIN_PASSWORD 不能与 RELAY_ADMIN_TOKEN 相同，请使用不同值。\n");
      continue;
    }
    return { value: answer, generated: false };
  }
}

export async function main(rawArgs = process.argv.slice(2)) {
  const options = parseRelayDeployArgs(rawArgs);
  if (options.help) {
    printUsage();
    return 0;
  }

  if (!isSupportedNodeVersion(process.versions.node)) {
    throw new Error(
      `Unsupported Node.js version v${process.versions.node}. MCP RepoBridge Relay requires Node.js 22.18+, 24.x, or 26.x.`
    );
  }

  const { env, envPath } = await resolveWorkingEnv(options);
  const relayDepsReady = hasRelayDependencies();
  const consoleDepsReady = hasConsoleDependencies();

  if (options.checkOnly) {
    let loginState = { loggedIn: false, email: undefined, account: undefined };
    if (relayDepsReady) {
      loginState = await checkCloudflareLogin(env);
    }
    logStep(`Node.js: v${process.versions.node} (ok)`);
    logStep(`relay/ dependencies: ${relayDepsReady ? "ready" : "missing (run `npm ci` in relay/)"}`);
    logStep(`relay/console/ dependencies: ${consoleDepsReady ? "ready" : "missing (run `npm ci --prefix console` in relay/)"}`);
    logStep(
      `Cloudflare login: ${
        !relayDepsReady
          ? "skipped (wrangler not installed)"
          : loginState.loggedIn
            ? `authenticated${loginState.account ? ` (${loginState.account})` : ""}${loginState.email ? ` <${loginState.email}>` : ""}`
            : "not logged in (run `npx wrangler login` in relay/ or run `npm run relay:deploy`)"
      }`
    );
    logStep(`Proxy: ${env.HTTPS_PROXY || env.HTTP_PROXY || "none (direct)"}`);
    const allReady = relayDepsReady && consoleDepsReady && loginState.loggedIn;
    return allReady ? 0 : 1;
  }

  // 1. Ensure relay/ and relay/console/ dependencies are installed
  if (options.install || !relayDepsReady) {
    await runNpmInRelay(["ci"], "Installing Cloudflare Worker dependencies in relay/ (npm ci)...", env);
  }
  if (options.install || !consoleDepsReady) {
    await runNpmInRelay(["ci", "--prefix", "console"], "Installing Relay Console dependencies in relay/console/ (npm ci)...", env);
  }

  // 2. Verify Cloudflare authentication (trigger interactive login if needed)
  logStep("Checking Cloudflare Wrangler authentication...");
  let auth = await checkCloudflareLogin(env);
  if (!auth.loggedIn) {
    if (options.yes && !process.stdin.isTTY) {
      throw new Error(
        "Not logged in to Cloudflare. Run `npm run relay:deploy` interactively or set CLOUDFLARE_API_TOKEN."
      );
    }
    logStep("Not logged in yet — launching `wrangler login` (follow the browser prompt)...");
    const loginRes = await runWrangler(["login"], { env });
    if (loginRes.code !== 0) {
      throw new Error(
        `wrangler login failed (exit ${loginRes.code}). If you are behind a local proxy, retry with --proxy http://127.0.0.1:7890.`
      );
    }
    auth = await checkCloudflareLogin(env);
    if (!auth.loggedIn) {
      throw new Error("Cloudflare login did not complete. Please verify your Cloudflare session and try again.");
    }
  }
  logStep(
    `Cloudflare authenticated${auth.account ? ` (${auth.account})` : ""}${auth.email ? ` <${auth.email}>` : ""}.`
  );

  // 3. Build Relay Console and deploy Worker first (ensures brand-new Workers exist before secret put)
  await runNpmInRelay(["run", "build:console"], "Building Relay Admin Console (relay/console/dist)...", env);

  const deployArgs = buildWranglerDeployArgs(options);
  logStep(`Deploying Cloudflare Worker (wrangler ${deployArgs.join(" ")})...`);
  const deployRes = await runWrangler(deployArgs, { env, capture: true, stream: true });
  if (deployRes.code !== 0) {
    const hint = !env.HTTPS_PROXY && !env.HTTP_PROXY
      ? " (If network access requires a local proxy, retry with --proxy http://127.0.0.1:7890)"
      : "";
    throw new Error(`wrangler deploy failed with exit code ${deployRes.code}.${hint}`);
  }

  const workerUrl = options.publicOrigin ?? extractDeployedWorkerUrl(`${deployRes.stdout}\n${deployRes.stderr}`);

  // 4. Configure required Worker secrets (RELAY_ADMIN_TOKEN & RELAY_ADMIN_PASSWORD)
  const interactive = !options.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const newlySetSecrets = {};

  try {
    if (!options.noSecrets) {
      logStep("Checking configured Worker secrets...");
      const existingSecrets = await listRemoteSecrets(options, env);
      const missingSecrets = REQUIRED_RELAY_SECRETS.filter((name) => options.rotateSecrets || !existingSecrets.has(name));

      if (missingSecrets.length === 0) {
        logStep("RELAY_ADMIN_TOKEN and RELAY_ADMIN_PASSWORD are already configured (pass --rotate-secrets to replace them).");
      } else {
        let tokenValue;
        for (const secretName of missingSecrets) {
          const resolved = await resolveSecretValue(secretName, {
            interactive,
            otherSecret: secretName === "RELAY_ADMIN_PASSWORD" ? tokenValue : undefined,
            rl
          });
          if (secretName === "RELAY_ADMIN_TOKEN") {
            tokenValue = resolved.value;
          }
          logStep(`Uploading secret ${secretName} to Cloudflare Worker...`);
          await putRemoteSecret(secretName, resolved.value, options, env);
          newlySetSecrets[secretName] = resolved;
        }
      }
    }

    // 5. Optionally save RELAY_BASE_URL (+ RELAY_ADMIN_TOKEN if freshly set) into private studio.env
    let savedStudioEnv = false;
    const studioEnvUpdates = {
      ...(workerUrl ? { RELAY_BASE_URL: workerUrl } : {}),
      ...(newlySetSecrets.RELAY_ADMIN_TOKEN ? { RELAY_ADMIN_TOKEN: newlySetSecrets.RELAY_ADMIN_TOKEN.value } : {}),
      ...(options.proxy ? { HTTP_PROXY: options.proxy, HTTPS_PROXY: options.proxy } : {})
    };

    if (Object.keys(studioEnvUpdates).length > 0) {
      let shouldSave = options.saveStudioEnv;
      if (!shouldSave && interactive) {
        const keysLabel = Object.keys(studioEnvUpdates).join(", ");
        const answer = (
          await rl.question(`\n是否将 ${keysLabel} 写入本机私有文件 ${envPath}（供 npm run up 自动加载，绝不写入 RELAY_ADMIN_PASSWORD）? [Y/n]: `)
        ).trim();
        shouldSave = answer === "" || /^y(?:es)?$/i.test(answer);
      }
      if (shouldSave) {
        try {
          await savePrivateStudioEnv(envPath, studioEnvUpdates);
          savedStudioEnv = true;
          logStep(`Saved private Studio env to ${envPath}`);
        } catch (error) {
          logStep(`Skipped saving studio.env: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    // 6. Print concise summary
    process.stdout.write("\n============================================================\n");
    process.stdout.write("  Cloudflare Worker Relay 部署完成\n");
    process.stdout.write("============================================================\n");
    if (workerUrl) {
      process.stdout.write(`  Worker Base URL : ${workerUrl}\n`);
    } else {
      process.stdout.write("  Worker Base URL : (请查看上方 wrangler deploy 输出中的 *.workers.dev 地址)\n");
    }
    if (options.disableConsole) {
      process.stdout.write("  Admin Console   : 已关闭 (RELAY_DISABLE_CONSOLE=true；Studio 配对与 OAuth 正常可用)\n");
    }
    if (newlySetSecrets.RELAY_ADMIN_TOKEN) {
      process.stdout.write(`\n  [新生成/写入] RELAY_ADMIN_TOKEN (Worker 级 · 给 Studio 首次配对用):\n`);
      process.stdout.write(`    ${newlySetSecrets.RELAY_ADMIN_TOKEN.value}\n`);
    }
    if (newlySetSecrets.RELAY_ADMIN_PASSWORD) {
      process.stdout.write(`\n  [新生成/写入] RELAY_ADMIN_PASSWORD (Worker 级 · 给浏览器 Gemini OAuth 同意页用):\n`);
      process.stdout.write(`    ${newlySetSecrets.RELAY_ADMIN_PASSWORD.value}\n`);
      process.stdout.write("    ↑ 请立即保存到你的密码管理器，脚本不会将其落盘。\n");
    }
    if (savedStudioEnv) {
      process.stdout.write(`\n  Studio 环境文件 : 已更新 ${envPath}（下次运行 npm run up / start.cmd 自动加载）\n`);
    }
    process.stdout.write("\n  下一步:\n");
    process.stdout.write("    1. 运行 npm run up（或双击 start.cmd）打开本地 Studio\n");
    process.stdout.write("    2. 在项目配置选择「Cloudflare Worker Relay + OAuth 2.1」，填入 Base URL 与 RELAY_ADMIN_TOKEN 完成首次配对\n");
    process.stdout.write("    3. 在 Gemini DevMode 添加生成的 https://<Worker>/mcp/<connectorId>，弹出同意页时输入 RELAY_ADMIN_PASSWORD\n");
    process.stdout.write("============================================================\n");
  } finally {
    rl?.close();
  }

  return 0;
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (error) => {
      process.stderr.write(`[RelayDeploy] Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(typeof error?.exitCode === "number" && error.exitCode > 0 ? error.exitCode : 1);
    }
  );
}
