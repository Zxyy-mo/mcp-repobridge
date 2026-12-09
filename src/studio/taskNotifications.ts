import path from "node:path";
import fs from "node:fs/promises";
import { awaitingLocalApproval, scanCodexTasks } from "../codexHandoff/taskStore.js";
import { readBoundedFile } from "../utils/safeFile.js";
import { readRuntimeConfigIfExists, writePrivateFileAtomic } from "../control/bridgeController.js";
import { sendOsNotification } from "./osNotifier.js";
import type { StudioProjectRecord, StudioProjectRegistry } from "./projectRegistry.js";

const agents = { agy: "Antigravity", claude: "Claude Code", codex: "Codex" };
const operations: Record<string, string> = {
  read: "读取文件", edit: "修改文件", delete: "删除文件", move: "移动文件", execute: "执行命令",
  fetch: "访问网络", search: "搜索", think: "思考", switch_mode: "切换模式"
};
type Notice = { key: string; projectId: string; body: string };
type ProjectState = {
  settled: Set<string>;
  approvals: Map<string, { id: string; reminded: boolean }>;
  pendingCount: number;
};
const settingsFile = "studio-notifications.json";

export class TaskNotifications {
  private enabled = false;
  private readonly startedAt = Date.now();
  private readonly projects = new Map<string, ProjectState>();
  private events: Notice[] = [];
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private scanning?: Promise<void>;

  constructor(private registry: StudioProjectRegistry, private notify = sendOsNotification) {}

  async start() {
    try {
      const file = path.join(await this.registry.ensureRegistryDir(), settingsFile);
      const stat = await fs.lstat(file);
      if (stat.isFile() && stat.nlink === 1 && stat.size <= 1024) {
        const handle = await fs.open(file, "r");
        try {
          const opened = await handle.stat();
          if (opened.dev === stat.dev && opened.ino === stat.ino) {
            this.enabled = JSON.parse((await readBoundedFile(handle, 1025)).toString("utf8")).enabled === true;
          }
        } finally { await handle.close(); }
      }
    } catch { /* Missing or invalid preferences default to off. */ }
    const poll = () => {
      this.scanning = this.scan().catch(() => {}).finally(() => {
        if (!this.stopped) this.timer = setTimeout(poll, 3000).unref();
      });
    };
    poll();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.scanning;
  }

  settings() { return { enabled: this.enabled }; }

  async setEnabled(enabled: boolean) {
    const dir = await this.registry.ensureRegistryDir();
    await writePrivateFileAtomic(dir, settingsFile, JSON.stringify({ enabled }));
    this.enabled = enabled;
    return this.settings();
  }

  test() { this.notify("本机系统通知测试"); }

  summary() {
    const pendingCounts = Object.fromEntries([...this.projects].map(([id, state]) => [id, state.pendingCount]));
    return { enabled: this.enabled, pendingCounts, events: this.events };
  }

  private publish(projectId: string, key: string, body: string, reminder = false) {
    if (this.stopped) return;
    if (!reminder) {
      this.events = [...this.events.slice(-63), { key, projectId, body }];
    }
    if (this.enabled) this.notify(body);
  }

  private async scan() {
    const registered = await this.registry.list();
    const ids = new Set(registered.map(project => project.id));
    for (const id of this.projects.keys()) if (!ids.has(id)) this.projects.delete(id);
    for (const project of registered) {
      if (this.stopped) break;
      // An unavailable project should not interrupt monitoring of the others.
      await this.scanProject(project).catch(() => {});
    }
  }

  private async scanProject(project: StudioProjectRecord) {
    const config = await readRuntimeConfigIfExists(project.projectRoot);
    if (!config?.codexHandoff.enabled || config.safetyMode !== "sandbox-plus-handoff") {
      const state = this.projects.get(project.id);
      if (state) state.pendingCount = 0;
      return;
    }
    const state: ProjectState = this.projects.get(project.id) ?? { settled: new Set(), approvals: new Map(), pendingCount: 0 };
    this.projects.set(project.id, state);
    let pendingCount = 0;
    const name = /^[\p{L}\p{M}\p{N} ._()（）-]+$/u.test(project.name) ? project.name : "本地项目";
    for await (const task of scanCodexTasks(config, state.settled)) {
      if (this.stopped) return;
      if (!task.providerId || task.status === "canceled") {
        state.settled.add(task.id);
        state.approvals.delete(task.id);
        continue;
      }
      const prefix = `${name}：${agents[task.providerId]}`;
      if (task.status === "succeeded" || task.status === "failed") {
        state.settled.add(task.id);
        state.approvals.delete(task.id);
        // updatedAt is stamped by the durable terminal transition, including for tasks shorter than a poll.
        if (Date.parse(task.updatedAt) > this.startedAt) {
          this.publish(project.id, `${task.id}:${task.status}`, prefix + (task.status === "succeeded" ? " 任务已完成" : " 任务失败"));
        }
        continue;
      }
      const approval = awaitingLocalApproval(task);
      if (!approval || !task.permission) {
        state.approvals.delete(task.id);
        continue;
      }
      const id = task.permission.id;
      pendingCount++;
      const body = prefix + " 等待批准" + (operations[approval.kind ?? "other"] ?? "操作");
      const previous = state.approvals.get(task.id);
      if (previous?.id !== id) {
        state.approvals.set(task.id, { id, reminded: false });
        this.publish(project.id, id, body);
      } else if (task.worker && !previous.reminded && this.enabled) {
        const timeout = config.codexHandoff.taskTimeoutMs;
        const remaining = Date.parse(task.worker.startedAt) + timeout - Date.now();
        if (remaining > 0 && remaining <= Math.min(60_000, timeout / 10)) {
          previous.reminded = true;
          this.publish(project.id, id, body + "（即将超时）", true);
        }
      }
    }
    state.pendingCount = pendingCount;
  }
}
