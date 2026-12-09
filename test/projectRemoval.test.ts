import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioProjectRegistry } from "../src/studio/projectRegistry.js";
import { startStudioServer, type RunningStudioServer } from "../src/studio/studioServer.js";
import { privateFixture } from "./helpers.js";

const tempDirs: string[] = [];
let studio: RunningStudioServer | undefined;

afterEach(async () => {
  if (studio) {
    await studio.close().catch(() => undefined);
    studio = undefined;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Studio project removal", () => {
  it("does not re-seed the default project after the user removes the last project", async () => {
    const root = await privateFixture("project-removal-");
    tempDirs.push(root);
    const projectDir = path.join(root, "repo");
    const registryPath = path.join(root, "studio-projects.json");
    await fs.mkdir(projectDir, { recursive: true });

    const registry = new StudioProjectRegistry(registryPath);
    const seeded = await registry.listOrSeed(projectDir, 8766);
    expect(seeded).toHaveLength(1);

    await registry.remove(seeded[0].id);
    const afterRemove = await registry.listOrSeed(projectDir, 8766);
    expect(afterRemove).toEqual([]);
  });

  it("allows deleting the last project via DELETE /api/projects/:id without resurrecting it", async () => {
    const root = await privateFixture("project-removal-api-");
    tempDirs.push(root);
    const projectDir = path.join(root, "repo");
    await fs.mkdir(projectDir, { recursive: true });

    studio = await startStudioServer({
      port: 0,
      defaultProjectRoot: projectDir,
      bootstrapToken: "remove-last-token",
      registryPath: path.join(root, "studio-projects.json")
    });

    const headers = {
      Authorization: `Bearer ${studio.bootstrapToken}`,
      "X-Studio-Request": "1"
    };

    const initial = await fetch(`${studio.url}/api/projects`, { headers });
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as { projects: Array<{ id: string }> };
    expect(initialBody.projects).toHaveLength(1);

    const del = await fetch(`${studio.url}/api/projects/${encodeURIComponent(initialBody.projects[0].id)}`, {
      method: "DELETE",
      headers
    });
    expect(del.status).toBe(200);

    const after = await fetch(`${studio.url}/api/projects`, { headers });
    expect(after.status).toBe(200);
    const afterBody = (await after.json()) as { projects: Array<{ id: string }> };
    expect(afterBody.projects).toEqual([]);
  });
});
