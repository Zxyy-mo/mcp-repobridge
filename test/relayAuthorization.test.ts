import { describe, expect, it } from "vitest";
import { buildRuntimeConfig } from "../src/control/bridgeController.js";
import { addsRelayCapabilities, assertRelayAuth, historicalCapabilities, relayCapabilities, rotatedCredentials,
  type RelayConnectorState } from "../src/control/relayAuthorization.js";

const pairing: RelayConnectorState = {
  relayBaseUrl: "https://relay.test", connectorId: "fixture", authMode: "oauth", authGeneration: "generation",
  pairingSecret: "original", adminTokenEnv: "ADMIN", pairingSecretEnv: "PAIRING", createdAt: "original-date"
};
const config = (options: Parameters<typeof buildRuntimeConfig>[3]) => buildRuntimeConfig(
  process.cwd(), 8765, "TOKEN", options, pairing
);

describe("local relay authorization", () => {
  it("requires the requested mode and a nonempty OAuth generation", () => {
    for (const response of [{}, { authMode: "bearer" }, { authMode: "oauth" }, { authMode: "oauth", authGeneration: " " }]) {
      expect(() => assertRelayAuth(response, "oauth")).toThrow();
    }
    expect(() => assertRelayAuth(pairing, "bearer")).toThrow();
    expect(() => assertRelayAuth(pairing, "oauth")).not.toThrow();
    expect(() => assertRelayAuth({ authMode: "bearer" }, "bearer")).not.toThrow();
  });

  it("changes only the pairing secret and rotation time on ordinary rotation", () => {
    for (const changes of [{ authMode: "bearer" }, { authGeneration: "changed" }, { authGeneration: null }]) {
      expect(() => rotatedCredentials(pairing, { ...pairing, ...changes })).toThrow();
    }
    expect(rotatedCredentials(pairing, { ...pairing, connectorId: "other", createdAt: "other", pairingSecret: "new", rotatedAt: "now" }))
      .toEqual({ ...pairing, pairingSecret: "new", rotatedAt: "now" });
  });

  it("renews only for newly exposed capabilities, including execution, direct edits and host MCP", () => {
    const strict = relayCapabilities(config({ safetyMode: "read-only-strict" }));
    const sandbox = relayCapabilities(config({ safetyMode: "read-only-sandbox" }));
    const handoff = relayCapabilities(config({ safetyMode: "sandbox-plus-handoff", handoffAgents: { agy: process.execPath } }));
    const changedAgents = relayCapabilities(config({ safetyMode: "sandbox-plus-handoff", timeoutMs: 12000,
      handoffAgents: { claude: process.execPath, codex: process.execPath } }));
    const direct = relayCapabilities(config({ safetyMode: "workspace-direct-edit" }));
    const extensions = relayCapabilities(config({ safetyMode: "read-only-sandbox", extensions: true }));
    const host = relayCapabilities(config({ safetyMode: "read-only-sandbox", extensions: true, hostMcp: true }));
    for (const [previous, next] of [[strict, sandbox], [sandbox, handoff], [handoff, direct], [sandbox, extensions], [extensions, host]]) {
      expect(addsRelayCapabilities(previous, next)).toBe(true);
    }
    for (const [previous, next] of [[handoff, handoff], [handoff, changedAgents], [handoff, sandbox], [direct, strict], [host, extensions]]) {
      expect(addsRelayCapabilities(previous, next)).toBe(false);
    }
    expect(historicalCapabilities(config({ safetyMode: "sandbox-plus-handoff" }), pairing)).toEqual(handoff);
    expect(historicalCapabilities(config({ safetyMode: "sandbox-plus-handoff" }), { ...pairing, authGeneration: "other" })).toEqual(strict);
    expect(historicalCapabilities(undefined, pairing)).toEqual(strict);
  });
});
