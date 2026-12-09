import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { execFile } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { StudioProjectRegistry } from "../src/studio/projectRegistry.js";
import { sendOsNotification } from "../src/studio/osNotifier.js";
import { TaskNotifications } from "../src/studio/taskNotifications.js";
import { startStudioServer } from "../src/studio/studioServer.js";
import { readRuntimeConfigIfExists } from "../src/control/bridgeController.js";
import { scanCodexTasks, type CodexTask } from "../src/codexHandoff/taskStore.js";
import { testConfig } from "./helpers.js";

vi.mock("../src/control/bridgeController.js", { spy: true });
vi.mock("../src/codexHandoff/taskStore.js", { spy: true });
vi.mock("../src/studio/osNotifier.js", { spy: true });

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("sends fixed platform commands asynchronously with bounded runtime", async () => {
  const original = await vi.importActual<typeof import("../src/studio/osNotifier.js")>("../src/studio/osNotifier.js");
  const run = vi.fn(), body = "flow-api：Claude Code 等待批准执行命令";
  for (const platform of ["win32", "darwin", "linux"] as const) {
    original.sendOsNotification(body, platform, run as unknown as typeof execFile);
  }
  expect(run.mock.calls.map(call => call[0])).toEqual(["powershell.exe", "osascript", "notify-send"]);
  const args = run.mock.calls[0][1];
  expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
  expect(args[3]).toContain("ShowBalloonTip");
  expect(args.join(" ")).not.toMatch(/-EncodedCommand|-TypeDefinition|csc\.exe/i);
  expect(args[3]).not.toContain(body);
  expect(run.mock.calls[1][1]).toEqual(["-e", expect.stringContaining("display notification")]);
  expect(run.mock.calls[2][1].at(-1)).toBe(body);
  for (const [, , options, callback] of run.mock.calls) {
    expect(options).toMatchObject({ timeout: 10000, windowsHide: true, env: { REPOBRIDGE_NOTIFICATION: body } });
    expect(() => callback(new Error("unavailable desktop"))).not.toThrow();
  }
});

it("monitors all enabled projects without a tab and emits each redacted transition once", async () => {
  vi.useFakeTimers();
  const now = Date.now(), iso = (ms: number) => new Date(ms).toISOString();
  const registry = new StudioProjectRegistry();
  const projects = ["alpha", "beta", "disabled"].map(id => ({ id, name: id, projectRoot: id }));
  vi.spyOn(registry, "list").mockResolvedValue(projects as Awaited<ReturnType<typeof registry.list>>);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "studio-monitor-"));
  vi.spyOn(registry, "ensureRegistryDir").mockResolvedValue(dir);
  vi.mocked(readRuntimeConfigIfExists).mockImplementation(async root => testConfig(root, {
    safetyMode: "sandbox-plus-handoff", codexHandoff: { enabled: root !== "disabled", taskTimeoutMs: 80000 }
  }));
  const pending = (id: string, kind: string) => ({
    id, status: "running", providerId: "claude", updatedAt: iso(now), worker: { startedAt: iso(now - 70000) },
    permission: { id: id + "-perm", kind, title: "private command", requestedAt: iso(now),
      fields: [{ key: "path", value: "/private/file" }], diffs: [{ newText: "private diff" }] }, prompt: "private prompt"
  });
  const terminal = (id: string, status: string, time: number) => ({ id, status, providerId: "codex", updatedAt: iso(time) });
  const alpha = [pending("one", "execute"), terminal("old", "failed", now - 5000)];
  const beta = [pending("two", "/private/file")];
  const visited = new Set<string>();
  vi.mocked(scanCodexTasks).mockImplementation(async function* (config, skip) {
    visited.add(config.workspace.root);
    for (const task of config.workspace.root === "alpha" ? alpha : beta) {
      if (!skip?.has(task.id)) yield task as CodexTask;
    }
  });
  const send = vi.fn();
  const monitor = new TaskNotifications(registry, send);
  try {
    await monitor.setEnabled(true);
    await monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect([...visited]).toEqual(["alpha", "beta"]);
    expect(monitor.summary().pendingCounts).toEqual({ alpha: 1, beta: 1 });
    expect(send.mock.calls.flat()).toEqual(["alpha：Claude Code 等待批准执行命令", "beta：Claude Code 等待批准操作"]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(send.mock.calls.flat().filter(s => s.includes("即将超时"))).toHaveLength(2);
    alpha[0] = terminal("one", "succeeded", Date.now());
    alpha.push(terminal("short", "failed", Date.now())); // Started and failed between two polls.
    beta.length = 0;
    await vi.advanceTimersByTimeAsync(6000);
    expect(send.mock.calls.flat().slice(4)).toEqual(["alpha：Codex 任务已完成", "alpha：Codex 任务失败"]);
    expect(monitor.summary().pendingCounts).toEqual({ alpha: 0, beta: 0 });
    expect(JSON.stringify(monitor.summary())).not.toMatch(/private|old/);
    expect(monitor.summary().events.map(e => e.key)).toEqual(["one-perm", "two-perm", "one:succeeded", "short:failed"]);
    await monitor.setEnabled(false);
    beta.push(pending("new", "read"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(send).toHaveBeenCalledTimes(6);
    expect(monitor.summary().pendingCounts.beta).toBe(1);
  } finally {
    await monitor.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("protects notification APIs, persists opt-in across restarts, and tests without toggling settings", async () => {
  vi.mocked(sendOsNotification).mockImplementation(() => {});
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "studio-notify-api-"));
  const options = { port: 0, registryPath: path.join(dir, "studio-projects.json"), bootstrapToken: "test" };
  let studio = await startStudioServer(options);
  const api = (route: string, method = "GET", body?: unknown) => fetch(studio.url + "/api/notifications/" + route, {
    method, headers: { Authorization: "Bearer test", "X-Studio-Request": "1", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  try {
    for (const [route, method] of [["settings", "GET"], ["settings", "POST"], ["summary", "GET"], ["test", "POST"]]) {
      expect((await fetch(studio.url + "/api/notifications/" + route, { method, headers: { "X-Studio-Request": "1" } })).status).toBe(401);
    }
    expect((await fetch(studio.url + "/api/notifications/test", { method: "POST", headers: { Authorization: "Bearer test" } })).status).toBe(403);
    expect(await (await api("settings")).json()).toEqual({ enabled: false });
    expect((await api("test", "POST")).status).toBe(202);
    expect(sendOsNotification).toHaveBeenCalledWith("本机系统通知测试");
    expect((await api("settings", "POST", { enabled: "yes" })).status).toBe(400);
    expect(await (await api("settings", "POST", { enabled: true })).json()).toEqual({ enabled: true });
    await studio.close();
    studio = await startStudioServer(options);
    expect(await (await api("settings")).json()).toEqual({ enabled: true });
    expect(await (await api("summary")).json()).toEqual({ enabled: true, pendingCounts: {}, events: [] });
  } finally {
    await studio.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
