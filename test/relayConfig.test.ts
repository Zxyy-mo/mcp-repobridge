import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config/config.js";

// Only the parts a runtime config needs to be valid; everything else defaults.
const base = {
  server: {},
  workspace: { root: "/tmp/project" },
  sandbox: { containerName: "c", image: "i" },
  policy: {},
  audit: {}
};

describe("relay config", () => {
  it("defaults to disabled with a keepalive interval well under the silence timeout", () => {
    const config = ConfigSchema.parse(base);
    expect(config.relay.enabled).toBe(false);
    expect(config.relay.heartbeatIntervalMs).toBeLessThan(config.relay.heartbeatTimeoutMs);
  });

  it("accepts a custom pair where the interval is smaller than the timeout", () => {
    const config = ConfigSchema.parse({ ...base, relay: { heartbeatIntervalMs: 5000, heartbeatTimeoutMs: 20000 } });
    expect(config.relay.heartbeatIntervalMs).toBe(5000);
  });

  it("rejects an interval that is not smaller than the timeout, which would drop healthy connections", () => {
    const result = ConfigSchema.safeParse({ ...base, relay: { heartbeatIntervalMs: 20000, heartbeatTimeoutMs: 20000 } });
    expect(result.success).toBe(false);
    expect(JSON.stringify((result as { error: unknown }).error)).toContain("heartbeatIntervalMs");
  });

  it("rejects a shorter timeout than the default interval when only the timeout is overridden", () => {
    expect(ConfigSchema.safeParse({ ...base, relay: { heartbeatTimeoutMs: 10000 } }).success).toBe(false);
  });
});
