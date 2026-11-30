import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("relay protocol mirror", () => {
  it("keeps src/relay/protocol.ts and relay/src/protocol.ts byte-for-byte identical", async () => {
    const nodeSide = await fs.readFile(path.join(here, "../src/relay/protocol.ts"), "utf8");
    const workerSide = await fs.readFile(path.join(here, "../relay/src/protocol.ts"), "utf8");
    expect(workerSide).toBe(nodeSide);
  });
});
