import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgentPathsSchema, SafetyModeSchema, type AgentPaths } from "../config/config.js";
import {
  DEFAULT_MCP_PORT,
  type ClientPreset,
  type RelayAuthMode,
  type SafetyMode,
  type TunnelMode,
  writePrivateFileAtomic
} from "../control/bridgeController.js";
import { normalizeRelayProxyUrl } from "../net/envProxy.js";
import { CLIENT_PRESET_SETTINGS } from "../control/clientPresetSettings.js";

const ClientPresetSchema = z.enum([
  "gemini-superassistant",
  "gemini-devmode",
  "local-cli",
  "chatgpt"
]);



const TunnelModeSchema = z.enum(["none", "local", "external", "cloudflare", "worker-relay"]);
const RelayAuthModeSchema = z.enum(["bearer", "oauth"]);

const StudioProjectRecordSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  projectRoot: z.string().min(1).max(4096),
  port: z.number().int().min(1).max(65535),
  clientPreset: ClientPresetSchema.default("gemini-superassistant"),
  safetyMode: SafetyModeSchema.default("read-only-strict"),
  handoffAgents: AgentPathsSchema.optional(),
  tunnel: TunnelModeSchema.default("none"),
  publicBaseUrl: z.string().optional(),
  relayBaseUrl: z.string().optional(),
  relayProxyUrl: z.string().optional(),
  relayConnectorId: z.string().optional(),
  relayAuthMode: RelayAuthModeSchema.optional(),
  toolProfile: z.enum(["full", "compact"]).default("compact"),
  toolResultMode: z.enum(["summary-only", "text-and-structured"]).default("text-and-structured"),
  sessionMode: z.enum(["stateful", "auto", "stateless"]).default("auto"),
  maxReadBytes: z.number().int().positive().max(16 * 1024 * 1024).default(65536),
  maxBatchReadBytes: z.number().int().positive().max(32 * 1024 * 1024).optional(),
  maxOutputBytes: z.number().int().positive().max(4 * 1024 * 1024).optional(),
  allowedOrigins: z.array(z.string().min(1)).max(50).default([
    "https://chatgpt.com",
    "https://chat.openai.com",
    "https://gemini.google.com"
  ]),
  createdAt: z.string(),
  updatedAt: z.string()
});

const StudioRegistryFileSchema = z.object({
  version: z.literal(1),
  projects: z.array(StudioProjectRecordSchema)
});

export type StudioProjectRecord = z.infer<typeof StudioProjectRecordSchema>;

export type AddStudioProjectInput = {
  name?: string;
  projectRoot: string;
  port?: number;
  clientPreset?: ClientPreset;
  safetyMode?: SafetyMode;
  handoffAgents?: AgentPaths;
  tunnel?: TunnelMode;
  publicBaseUrl?: string;
  relayBaseUrl?: string;
  relayProxyUrl?: string;
  relayConnectorId?: string;
  relayAuthMode?: RelayAuthMode;
  toolProfile?: "full" | "compact";
  toolResultMode?: "summary-only" | "text-and-structured";
  sessionMode?: "stateful" | "auto" | "stateless";
  maxReadBytes?: number;
  maxBatchReadBytes?: number;
  maxOutputBytes?: number;
  allowedOrigins?: string[];
};

export type UpdateStudioProjectPatch = Partial<Omit<AddStudioProjectInput, "projectRoot">>;

export function defaultStudioRegistryDir(): string {
  return path.join(os.homedir(), ".mcp-repobridge");
}

export function defaultStudioRegistryPath(): string {
  return path.join(defaultStudioRegistryDir(), "studio-projects.json");
}

export class StudioProjectRegistry {
  private readonly registryPath: string;
  private readonly registryDir: string;
  private readonly registryFileName: string;
  private lock: Promise<void> = Promise.resolve();

  constructor(registryPath = defaultStudioRegistryPath()) {
    this.registryPath = path.resolve(registryPath);
    this.registryDir = path.dirname(this.registryPath);
    this.registryFileName = path.basename(this.registryPath);
  }

  getDirectory(): string {
    return this.registryDir;
  }

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async ensureRegistryDir(): Promise<string> {
    const stat = await fs.lstat(this.registryDir).catch(() => undefined);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing to use symlinked or non-directory Studio registry path: ${this.registryDir}`);
      }
    } else {
      await fs.mkdir(this.registryDir, { recursive: true, mode: 0o700 });
    }
    const realDir = await fs.realpath(this.registryDir);
    if (process.platform !== "win32") {
      await fs.chmod(realDir, 0o700).catch(() => undefined);
    }
    return realDir;
  }

  private async readFileStateUnlocked(): Promise<{ initialized: boolean; projects: StudioProjectRecord[] }> {
    const stat = await fs.lstat(this.registryPath).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      return { initialized: false, projects: [] };
    }
    try {
      const raw = JSON.parse(await fs.readFile(this.registryPath, "utf8")) as unknown;
      const parsed = StudioRegistryFileSchema.safeParse(raw);
      return parsed.success
        ? { initialized: true, projects: parsed.data.projects }
        : { initialized: false, projects: [] };
    } catch {
      return { initialized: false, projects: [] };
    }
  }

  private async readUnlocked(): Promise<StudioProjectRecord[]> {
    return (await this.readFileStateUnlocked()).projects;
  }

  private async writeUnlocked(projects: StudioProjectRecord[]): Promise<void> {
    const realDir = await this.ensureRegistryDir();
    const payload = JSON.stringify({ version: 1, projects }, null, 2);
    await writePrivateFileAtomic(realDir, this.registryFileName, `${payload}\n`);
  }

  async listOrSeed(defaultProjectRoot: string, studioPort: number): Promise<StudioProjectRecord[]> {
    return this.runExclusive(async () => {
      const { initialized, projects } = await this.readFileStateUnlocked();
      if (initialized) return projects;

      const resolved = path.resolve(defaultProjectRoot);
      const stat = await fs.stat(resolved).catch(() => undefined);
      if (!stat?.isDirectory()) return [];

      const now = new Date().toISOString();
      const port = await allocateAvailablePort([], studioPort);
      const seeded: StudioProjectRecord = {
        id: `proj_${randomBytes(6).toString("hex")}`,
        name: path.basename(resolved) || "workspace",
        projectRoot: resolved,
        port,
        clientPreset: "gemini-superassistant",
        safetyMode: "read-only-strict",
        tunnel: "none",
        ...CLIENT_PRESET_SETTINGS["gemini-superassistant"],
        allowedOrigins: [
          "https://chatgpt.com",
          "https://chat.openai.com",
          "https://gemini.google.com"
        ],
        createdAt: now,
        updatedAt: now
      };
      await this.writeUnlocked([seeded]);
      return [seeded];
    });
  }

  async list(): Promise<StudioProjectRecord[]> {
    return this.runExclusive(() => this.readUnlocked());
  }

  async findById(id: string): Promise<StudioProjectRecord | undefined> {
    const all = await this.list();
    return all.find((item) => item.id === id);
  }

  async add(input: AddStudioProjectInput, studioPort: number): Promise<StudioProjectRecord> {
    return this.runExclusive(async () => {
      const resolvedRoot = path.resolve(input.projectRoot.trim());
      const stat = await fs.stat(resolvedRoot).catch(() => undefined);
      if (!stat?.isDirectory()) {
        throw new Error(`项目目录不存在或不是有效文件夹：${resolvedRoot}`);
      }
      const canonicalRoot = await fs.realpath(resolvedRoot);
      const projects = await this.readUnlocked();
      for (const existing of projects) {
        const existingReal = await fs.realpath(existing.projectRoot).catch(() => path.resolve(existing.projectRoot));
        if (existingReal === canonicalRoot) {
          throw new Error(`该项目目录已在工作台中（${existing.name}），请直接从左侧列表选择。`);
        }
      }

      const usedPorts = projects.map((item) => item.port);
      const requestedPort = input.port ?? (await allocateAvailablePort(usedPorts, studioPort));
      if (requestedPort === studioPort) {
        throw new Error(`端口 ${requestedPort} 与 Local Setup Studio 控制面端口冲突，请选择其他端口。`);
      }

      const preset = input.clientPreset ?? "gemini-superassistant";
      const settings = CLIENT_PRESET_SETTINGS[preset];
      const isSuperAssistant = preset === "gemini-superassistant";
      const tunnel = input.tunnel ?? (isSuperAssistant ? "none" : "worker-relay");
      const relayAuthMode: RelayAuthMode | undefined =
        input.relayAuthMode ?? (tunnel === "worker-relay" ? (preset === "gemini-devmode" ? "oauth" : "bearer") : undefined);
      const now = new Date().toISOString();
      const record: StudioProjectRecord = StudioProjectRecordSchema.parse({
        id: `proj_${randomBytes(6).toString("hex")}`,
        name: input.name?.trim() || path.basename(resolvedRoot) || "project",
        projectRoot: resolvedRoot,
        port: requestedPort,
        clientPreset: preset,
        safetyMode: input.safetyMode ?? "read-only-strict",
        handoffAgents: input.handoffAgents,
        tunnel,
        publicBaseUrl: input.publicBaseUrl?.trim() || undefined,
        relayBaseUrl: input.relayBaseUrl?.trim() || undefined,
        relayProxyUrl: input.relayProxyUrl?.trim() ? normalizeRelayProxyUrl(input.relayProxyUrl) : undefined,
        relayConnectorId: input.relayConnectorId?.trim() || undefined,
        relayAuthMode,
        toolProfile: input.toolProfile ?? settings.toolProfile,
        toolResultMode: input.toolResultMode ?? settings.toolResultMode,
        sessionMode: input.sessionMode ?? settings.sessionMode,
        maxReadBytes: input.maxReadBytes ?? settings.maxReadBytes,
        maxBatchReadBytes: input.maxBatchReadBytes ?? settings.maxBatchReadBytes,
        maxOutputBytes: input.maxOutputBytes ?? settings.maxOutputBytes,
        allowedOrigins: input.allowedOrigins && input.allowedOrigins.length > 0
          ? input.allowedOrigins
          : ["https://chatgpt.com", "https://chat.openai.com", "https://gemini.google.com"],
        createdAt: now,
        updatedAt: now
      });

      await this.writeUnlocked([...projects, record]);
      return record;
    });
  }

  async update(id: string, patch: UpdateStudioProjectPatch, studioPort: number): Promise<StudioProjectRecord> {
    return this.runExclusive(async () => {
      const projects = await this.readUnlocked();
      const index = projects.findIndex((item) => item.id === id);
      if (index < 0) {
        throw new Error(`未找到项目（id: ${id}）。`);
      }
      const current = projects[index];
      if (patch.port !== undefined && patch.port === studioPort) {
        throw new Error(`端口 ${patch.port} 与 Studio 控制面冲突，请使用其他端口。`);
      }
      const definedPatch = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined)
      ) as UpdateStudioProjectPatch;
      const updated: StudioProjectRecord = StudioProjectRecordSchema.parse({
        ...current,
        ...(patch.clientPreset && patch.clientPreset !== current.clientPreset
          ? CLIENT_PRESET_SETTINGS[patch.clientPreset]
          : {}),
        ...definedPatch,
        name: definedPatch.name !== undefined ? definedPatch.name.trim() || current.name : current.name,
        publicBaseUrl:
          definedPatch.publicBaseUrl !== undefined ? definedPatch.publicBaseUrl.trim() || undefined : current.publicBaseUrl,
        relayBaseUrl:
          definedPatch.relayBaseUrl !== undefined ? definedPatch.relayBaseUrl.trim() || undefined : current.relayBaseUrl,
        relayProxyUrl:
          definedPatch.relayProxyUrl !== undefined
            ? definedPatch.relayProxyUrl.trim()
              ? normalizeRelayProxyUrl(definedPatch.relayProxyUrl)
              : undefined
            : current.relayProxyUrl,
        relayConnectorId:
          definedPatch.relayConnectorId !== undefined
            ? definedPatch.relayConnectorId.trim() || undefined
            : current.relayConnectorId,
        updatedAt: new Date().toISOString()
      });
      const next = [...projects];
      next[index] = updated;
      await this.writeUnlocked(next);
      return updated;
    });
  }

  async upsertByRoot(input: AddStudioProjectInput, studioPort: number): Promise<StudioProjectRecord> {
    return this.runExclusive(async () => {
      const resolvedRoot = path.resolve(input.projectRoot.trim());
      const canonicalRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
      const projects = await this.readUnlocked();
      let existingIndex = -1;
      for (let idx = 0; idx < projects.length; idx += 1) {
        const real = await fs.realpath(projects[idx].projectRoot).catch(() => path.resolve(projects[idx].projectRoot));
        if (real === canonicalRoot) {
          existingIndex = idx;
          break;
        }
      }
      const now = new Date().toISOString();
      if (existingIndex >= 0) {
        const current = projects[existingIndex];
        const updated: StudioProjectRecord = StudioProjectRecordSchema.parse({
          ...current,
          ...(input.clientPreset && input.clientPreset !== current.clientPreset
            ? CLIENT_PRESET_SETTINGS[input.clientPreset]
            : {}),
          ...(input.name ? { name: input.name.trim() || current.name } : {}),
          ...(input.port !== undefined && input.port !== studioPort ? { port: input.port } : {}),
          ...(input.clientPreset ? { clientPreset: input.clientPreset } : {}),
          ...(input.safetyMode ? { safetyMode: input.safetyMode } : {}),
          ...(input.handoffAgents !== undefined ? { handoffAgents: input.handoffAgents } : {}),
          ...(input.tunnel ? { tunnel: input.tunnel } : {}),
          ...(input.publicBaseUrl !== undefined ? { publicBaseUrl: input.publicBaseUrl.trim() || undefined } : {}),
          ...(input.relayBaseUrl !== undefined ? { relayBaseUrl: input.relayBaseUrl.trim() || undefined } : {}),
          ...(input.relayProxyUrl !== undefined
            ? { relayProxyUrl: input.relayProxyUrl.trim() ? normalizeRelayProxyUrl(input.relayProxyUrl) : undefined }
            : {}),
          ...(input.relayConnectorId !== undefined ? { relayConnectorId: input.relayConnectorId.trim() || undefined } : {}),
          ...(input.relayAuthMode !== undefined ? { relayAuthMode: input.relayAuthMode } : {}),
          ...(input.toolProfile ? { toolProfile: input.toolProfile } : {}),
          ...(input.toolResultMode ? { toolResultMode: input.toolResultMode } : {}),
          ...(input.sessionMode ? { sessionMode: input.sessionMode } : {}),
          ...(input.maxReadBytes !== undefined ? { maxReadBytes: input.maxReadBytes } : {}),
          ...(input.maxBatchReadBytes !== undefined ? { maxBatchReadBytes: input.maxBatchReadBytes } : {}),
          ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
          ...(input.allowedOrigins && input.allowedOrigins.length > 0 ? { allowedOrigins: input.allowedOrigins } : {}),
          updatedAt: now
        });
        const next = [...projects];
        next[existingIndex] = updated;
        await this.writeUnlocked(next);
        return updated;
      }

      const usedPorts = projects.map((item) => item.port);
      const port = input.port && input.port !== studioPort
        ? input.port
        : await allocateAvailablePort(usedPorts, studioPort);
      const preset = input.clientPreset ?? "gemini-superassistant";
      const settings = CLIENT_PRESET_SETTINGS[preset];
      const record: StudioProjectRecord = StudioProjectRecordSchema.parse({
        id: `proj_${randomBytes(6).toString("hex")}`,
        name: input.name?.trim() || path.basename(resolvedRoot) || "project",
        projectRoot: resolvedRoot,
        port,
        clientPreset: preset,
        safetyMode: input.safetyMode ?? "read-only-strict",
        handoffAgents: input.handoffAgents,
        tunnel: input.tunnel ?? "none",
        publicBaseUrl: input.publicBaseUrl?.trim() || undefined,
        relayBaseUrl: input.relayBaseUrl?.trim() || undefined,
        relayProxyUrl: input.relayProxyUrl?.trim() ? normalizeRelayProxyUrl(input.relayProxyUrl) : undefined,
        relayConnectorId: input.relayConnectorId?.trim() || undefined,
        relayAuthMode: input.relayAuthMode,
        toolProfile: input.toolProfile ?? settings.toolProfile,
        toolResultMode: input.toolResultMode ?? settings.toolResultMode,
        sessionMode: input.sessionMode ?? settings.sessionMode,
        maxReadBytes: input.maxReadBytes ?? settings.maxReadBytes,
        maxBatchReadBytes: input.maxBatchReadBytes ?? settings.maxBatchReadBytes,
        maxOutputBytes: input.maxOutputBytes ?? settings.maxOutputBytes,
        allowedOrigins: input.allowedOrigins && input.allowedOrigins.length > 0
          ? input.allowedOrigins
          : ["https://chatgpt.com", "https://chat.openai.com", "https://gemini.google.com"],
        createdAt: now,
        updatedAt: now
      });
      await this.writeUnlocked([...projects, record]);
      return record;
    });
  }

  async remove(id: string): Promise<StudioProjectRecord> {
    return this.runExclusive(async () => {
      const projects = await this.readUnlocked();
      const index = projects.findIndex((item) => item.id === id);
      if (index < 0) {
        throw new Error(`未找到项目（id: ${id}）。`);
      }
      const [removed] = projects.splice(index, 1);
      await this.writeUnlocked(projects);
      return removed;
    });
  }

  async suggestNextPort(studioPort: number): Promise<number> {
    const projects = await this.list();
    return allocateAvailablePort(projects.map((item) => item.port), studioPort);
  }
}

export async function allocateAvailablePort(usedPorts: number[], studioPort: number): Promise<number> {
  const blocked = new Set<number>([...usedPorts, studioPort]);
  for (let candidate = DEFAULT_MCP_PORT; candidate < DEFAULT_MCP_PORT + 200; candidate += 1) {
    if (blocked.has(candidate)) continue;
    if (await isLoopbackPortFree(candidate)) {
      return candidate;
    }
  }
  return DEFAULT_MCP_PORT;
}

function isLoopbackPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}
