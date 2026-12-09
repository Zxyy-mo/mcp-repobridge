import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentId } from "../config/config.js";
import { detectAgentProtocol, type AgentProtocol } from "./nativeAgents.js";
import { isInside } from "./privateState.js";

export type DiscoverySource = "path" | "npm-global" | "pnpm-global" | "vendor-default";

export type DiscoveredAgent = {
  id: AgentId;
  found: boolean;
  path?: string;
  source?: DiscoverySource;
  protocol?: AgentProtocol;
  candidates: string[];
};

export type AgentDiscoveryResult = {
  agents: Record<AgentId, DiscoveredAgent>;
  scannedAt: string;
};

export type DiscoverLocalAgentsOptions = {
  projectRoot?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  execPath?: string;
  repoRoot?: string;
  extraPackageRoots?: string[];
  extraVendorPaths?: Partial<Record<AgentId, string[]>>;
};

type PackageSpec = {
  packageName: string;
  binName: string;
  fallbackRelativeEntries: string[];
};

type AgentSpec = {
  id: AgentId;
  nativeBinaries: { win32: string[]; posix: string[] };
  nativeShimNames: string[];
  nativePackages: PackageSpec[];
  adapterBinaries: { win32: string[]; posix: string[] };
  adapterShimNames: string[];
  adapterPackages: PackageSpec[];
};

const AGENT_SPECS: readonly AgentSpec[] = [
  {
    id: "agy",
    nativeBinaries: { win32: ["agy.exe"], posix: ["agy"] },
    nativeShimNames: ["agy.ps1", "agy.cmd", "agy.CMD"],
    nativePackages: [],
    adapterBinaries: { win32: [], posix: [] },
    adapterShimNames: [],
    adapterPackages: []
  },
  {
    id: "claude",
    nativeBinaries: { win32: ["claude.exe"], posix: ["claude"] },
    nativeShimNames: ["claude.ps1", "claude.cmd", "claude.CMD"],
    nativePackages: [
      {
        packageName: "@anthropic-ai/claude-code",
        binName: "claude",
        fallbackRelativeEntries: ["bin/claude.exe", "cli.js", "dist/cli.js"]
      }
    ],
    adapterBinaries: { win32: ["claude-agent-acp.exe"], posix: ["claude-agent-acp"] },
    adapterShimNames: ["claude-agent-acp.ps1", "claude-agent-acp.cmd", "claude-agent-acp.CMD"],
    adapterPackages: [
      {
        packageName: "@agentclientprotocol/claude-agent-acp",
        binName: "claude-agent-acp",
        fallbackRelativeEntries: ["dist/index.js", "bin/claude-agent-acp.js"]
      }
    ]
  },
  {
    id: "codex",
    nativeBinaries: { win32: ["codex.exe"], posix: ["codex"] },
    nativeShimNames: ["codex.ps1", "codex.cmd", "codex.CMD"],
    nativePackages: [
      {
        packageName: "@openai/codex",
        binName: "codex",
        fallbackRelativeEntries: ["bin/codex.js", "bin/codex.exe"]
      }
    ],
    adapterBinaries: { win32: ["codex-acp.exe"], posix: ["codex-acp"] },
    adapterShimNames: ["codex-acp.ps1", "codex-acp.cmd", "codex-acp.CMD"],
    adapterPackages: [
      {
        packageName: "@agentclientprotocol/codex-acp",
        binName: "codex-acp",
        fallbackRelativeEntries: ["dist/index.js", "bin/codex-acp.js"]
      }
    ]
  }
];

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAX_CANDIDATES = 5;
const MAX_SHIM_BYTES = 4096;

function splitPathEnv(raw: string | undefined, platform: NodeJS.Platform): string[] {
  if (!raw) return [];
  const sep = platform === "win32" ? ";" : ":";
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const part of raw.split(sep)) {
    const trimmed = part.trim().replace(/^"+|"+$/g, "");
    if (!trimmed) continue;
    const normalized = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    dirs.push(trimmed);
  }
  return dirs;
}

function isJsEntry(filePath: string): boolean {
  return /\.(?:c|m)?js$/i.test(filePath);
}

function isSupportedExecutableName(filePath: string, platform: NodeJS.Platform): boolean {
  if (isJsEntry(filePath)) return true;
  if (platform === "win32") return /\.exe$/i.test(filePath);
  return !/\.(?:cmd|bat|ps1)$/i.test(filePath);
}

async function resolveRealIfExists(target: string | undefined): Promise<string | undefined> {
  if (!target) return undefined;
  try {
    return await fs.realpath(target);
  } catch {
    return undefined;
  }
}

async function validateAgentCandidate(
  candidatePath: string,
  platform: NodeJS.Platform,
  excludedRoots: readonly string[]
): Promise<string | undefined> {
  if (!candidatePath || !path.isAbsolute(candidatePath)) return undefined;
  let realPath: string;
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    realPath = await fs.realpath(candidatePath);
    stat = await fs.stat(realPath);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  if (!isSupportedExecutableName(realPath, platform)) return undefined;
  if (platform !== "win32" && !isJsEntry(realPath) && (stat.mode & 0o111) === 0) {
    return undefined;
  }
  for (const root of excludedRoots) {
    if (isInside(root, realPath)) return undefined;
  }
  return realPath;
}

// Safely parse npm/pnpm .ps1 or .cmd shims on Windows without executing them to locate
// the underlying native .exe or JavaScript entrypoint.
async function extractShimTargets(shimPath: string): Promise<string[]> {
  let content: string;
  try {
    const stat = await fs.stat(shimPath);
    if (!stat.isFile() || stat.size > MAX_SHIM_BYTES) return [];
    content = await fs.readFile(shimPath, "utf8");
  } catch {
    return [];
  }

  const baseDir = path.dirname(shimPath);
  const targets: string[] = [];
  const patterns = [
    /\$basedir[\\/]([^"'\r\n]+?\.(?:exe|c?m?js))/gi,
    /%~?dp0[\\/]?([^"'\r\n]+?\.(?:exe|c?m?js))/gi
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const rel = match[1]?.trim();
      if (!rel || rel.includes("$") || rel.includes("%")) continue;
      if (/(?:^|[\\/])node(?:\.exe)?$/i.test(rel)) continue;
      targets.push(path.resolve(baseDir, rel));
    }
  }
  return targets;
}

async function resolvePackageEntries(pkgDir: string, spec: PackageSpec): Promise<string[]> {
  const candidates: string[] = [];
  const pkgJsonPath = path.join(pkgDir, "package.json");
  try {
    const raw = await fs.readFile(pkgJsonPath, "utf8");
    const parsed = JSON.parse(raw) as { bin?: string | Record<string, string>; main?: string };
    if (typeof parsed.bin === "string" && parsed.bin.trim()) {
      candidates.push(path.resolve(pkgDir, parsed.bin));
    } else if (parsed.bin && typeof parsed.bin === "object") {
      if (typeof parsed.bin[spec.binName] === "string") {
        candidates.push(path.resolve(pkgDir, parsed.bin[spec.binName]));
      }
      for (const value of Object.values(parsed.bin)) {
        if (typeof value === "string" && value.trim()) {
          candidates.push(path.resolve(pkgDir, value));
        }
      }
    }
    if (typeof parsed.main === "string" && parsed.main.trim()) {
      candidates.push(path.resolve(pkgDir, parsed.main));
    }
  } catch {
    // Missing or malformed package.json; fall back to known entry locations.
  }

  for (const rel of spec.fallbackRelativeEntries) {
    candidates.push(path.resolve(pkgDir, rel));
  }
  return candidates;
}

async function listSubdirectories(parentDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(parentDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(parentDir, entry.name))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

async function collectGlobalPackageRoots(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  execPath: string,
  pathDirs: readonly string[],
  extraPackageRoots: readonly string[]
): Promise<Array<{ dir: string; source: DiscoverySource }>> {
  const results: Array<{ dir: string; source: DiscoverySource }> = [];
  const seen = new Set<string>();
  const add = (dir: string | undefined, source: DiscoverySource) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    const key = platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ dir: resolved, source });
  };

  for (const extra of extraPackageRoots) {
    add(extra, "npm-global");
  }

  const nodeDir = path.dirname(execPath);
  add(path.join(nodeDir, "node_modules"), "npm-global");
  add(path.join(nodeDir, "..", "lib", "node_modules"), "npm-global");

  if (env.NPM_CONFIG_PREFIX) {
    add(path.join(env.NPM_CONFIG_PREFIX, "node_modules"), "npm-global");
    add(path.join(env.NPM_CONFIG_PREFIX, "lib", "node_modules"), "npm-global");
  }

  const pnpmGlobalParents: string[] = [];
  if (env.PNPM_HOME) {
    pnpmGlobalParents.push(path.join(env.PNPM_HOME, "global"));
  }

  if (platform === "win32") {
    if (env.APPDATA) {
      add(path.join(env.APPDATA, "npm", "node_modules"), "npm-global");
    }
    if (env.LOCALAPPDATA) {
      pnpmGlobalParents.push(path.join(env.LOCALAPPDATA, "pnpm", "global"));
    }
    add(path.join(homeDir, ".npm-global", "node_modules"), "npm-global");
  } else {
    add("/opt/homebrew/lib/node_modules", "npm-global");
    add("/usr/local/lib/node_modules", "npm-global");
    add(path.join(homeDir, ".npm-global", "lib", "node_modules"), "npm-global");
    pnpmGlobalParents.push(
      path.join(homeDir, ".local", "share", "pnpm", "global"),
      path.join(homeDir, "Library", "pnpm", "global")
    );
  }

  for (const dir of pathDirs) {
    add(path.join(dir, "node_modules"), "npm-global");
    add(path.join(dir, "..", "lib", "node_modules"), "npm-global");
    if (/[\\/]pnpm(?:[\\/]|$)/i.test(dir)) {
      pnpmGlobalParents.push(path.join(dir, "global"));
      pnpmGlobalParents.push(path.join(dir, "..", "global"));
    }
  }

  const seenPnpmParents = new Set<string>();
  for (const parent of pnpmGlobalParents) {
    const resolvedParent = path.resolve(parent);
    const parentKey = platform === "win32" ? resolvedParent.toLowerCase() : resolvedParent;
    if (seenPnpmParents.has(parentKey)) continue;
    seenPnpmParents.add(parentKey);
    for (const versionDir of await listSubdirectories(resolvedParent)) {
      add(path.join(versionDir, "node_modules"), "pnpm-global");
      // pnpm v11 isolates global installs into hashed subdirectories under global/v11/<hash>/node_modules.
      for (const bucketDir of await listSubdirectories(versionDir)) {
        if (path.basename(bucketDir) === "node_modules") continue;
        add(path.join(bucketDir, "node_modules"), "pnpm-global");
      }
    }
  }

  return results;
}

function defaultVendorPaths(
  id: AgentId,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string
): string[] {
  if (id === "agy") {
    if (platform === "win32") {
      const localAppData = env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
      return [
        path.join(localAppData, "agy", "bin", "agy.exe"),
        path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
        path.join(homeDir, ".antigravity", "bin", "agy.exe")
      ];
    }
    if (platform === "darwin") {
      return [
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
        path.join(homeDir, ".local", "bin", "agy"),
        "/Applications/Antigravity.app/Contents/Resources/app/bin/agy"
      ];
    }
    return ["/usr/local/bin/agy", "/usr/bin/agy", path.join(homeDir, ".local", "bin", "agy")];
  }

  if (id === "claude") {
    if (platform === "win32") {
      const localAppData = env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
      return [
        path.join(homeDir, ".local", "bin", "claude.exe"),
        path.join(homeDir, ".claude", "local", "claude.exe"),
        path.join(localAppData, "Programs", "claude", "claude.exe"),
        path.join(homeDir, ".local", "bin", "claude-agent-acp.exe")
      ];
    }
    return [
      path.join(homeDir, ".local", "bin", "claude"),
      path.join(homeDir, ".claude", "local", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      "/opt/homebrew/bin/claude-agent-acp",
      "/usr/local/bin/claude-agent-acp"
    ];
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
    return [
      path.join(homeDir, ".local", "bin", "codex.exe"),
      path.join(homeDir, ".cargo", "bin", "codex.exe"),
      path.join(localAppData, "Programs", "codex", "codex.exe"),
      path.join(homeDir, ".local", "bin", "codex-acp.exe")
    ];
  }
  return [
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    path.join(homeDir, ".local", "bin", "codex"),
    path.join(homeDir, ".cargo", "bin", "codex"),
    "/opt/homebrew/bin/codex-acp",
    "/usr/local/bin/codex-acp"
  ];
}

export async function discoverLocalAgents(options: DiscoverLocalAgentsOptions = {}): Promise<AgentDiscoveryResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const execPath = options.execPath ?? process.execPath;
  const pathDirs = splitPathEnv(env.PATH ?? env.Path, platform);

  const excludedRoots = (
    await Promise.all([
      resolveRealIfExists(options.projectRoot),
      resolveRealIfExists(options.repoRoot ?? DEFAULT_REPO_ROOT)
    ])
  ).filter((root): root is string => Boolean(root));

  const packageRoots = await collectGlobalPackageRoots(
    platform,
    env,
    homeDir,
    execPath,
    pathDirs,
    options.extraPackageRoots ?? []
  );

  const agents = {} as Record<AgentId, DiscoveredAgent>;

  for (const spec of AGENT_SPECS) {
    const foundList: Array<{ path: string; source: DiscoverySource }> = [];
    const seen = new Set<string>();
    const consider = async (candidate: string, source: DiscoverySource) => {
      if (foundList.length >= MAX_CANDIDATES) return;
      const valid = await validateAgentCandidate(candidate, platform, excludedRoots);
      if (!valid) return;
      const key = platform === "win32" ? valid.toLowerCase() : valid;
      if (seen.has(key)) return;
      seen.add(key);
      foundList.push({ path: valid, source });
    };

    const scanPathEntries = async (binaries: readonly string[], shimNames: readonly string[]) => {
      for (const dir of pathDirs) {
        for (const name of binaries) {
          await consider(path.join(dir, name), "path");
        }
        if (platform === "win32") {
          for (const shim of shimNames) {
            const targets = await extractShimTargets(path.join(dir, shim));
            const shimSource: DiscoverySource = /[\\/]pnpm(?:[\\/]|$)/i.test(dir) ? "pnpm-global" : "path";
            for (const target of targets) {
              await consider(target, shimSource);
            }
          }
        }
      }
    };

    const scanPackageList = async (packages: readonly PackageSpec[]) => {
      for (const pkg of packages) {
        for (const root of packageRoots) {
          const pkgDir = path.join(root.dir, ...pkg.packageName.split("/"));
          for (const entry of await resolvePackageEntries(pkgDir, pkg)) {
            await consider(entry, root.source);
          }
        }
      }
    };

    // 1. Prefer the user's already-installed native CLI (zero extra adapters needed).
    await scanPathEntries(
      platform === "win32" ? spec.nativeBinaries.win32 : spec.nativeBinaries.posix,
      spec.nativeShimNames
    );
    await scanPackageList(spec.nativePackages);

    // 2. Well-known vendor installation paths + optional caller-injected paths.
    const vendorPaths = [
      ...(options.extraVendorPaths?.[spec.id] ?? []),
      ...defaultVendorPaths(spec.id, platform, env, homeDir)
    ];
    for (const candidate of vendorPaths) {
      await consider(candidate, "vendor-default");
    }

    // 3. Fallback / secondary support for optional ACP adapter packages.
    await scanPathEntries(
      platform === "win32" ? spec.adapterBinaries.win32 : spec.adapterBinaries.posix,
      spec.adapterShimNames
    );
    await scanPackageList(spec.adapterPackages);

    const best = foundList[0];
    agents[spec.id] = {
      id: spec.id,
      found: Boolean(best),
      path: best?.path,
      source: best?.source,
      protocol: best ? detectAgentProtocol(spec.id, best.path) : undefined,
      candidates: foundList.map((item) => item.path)
    };
  }

  return {
    agents,
    scannedAt: new Date().toISOString()
  };
}
