import { z } from "zod";
import type { RuntimeConfig } from "../config/config.js";

export const DEFAULT_RELAY_ADMIN_TOKEN_ENV = "RELAY_ADMIN_TOKEN";
export const DEFAULT_RELAY_PAIRING_SECRET_ENV = "SECURE_MCP_RELAY_PAIRING_SECRET";

export const RelayAuthModeSchema = z.enum(["bearer", "oauth"]);
const RelayCapabilitySchema = z.enum(["read", "sandbox-exec", "handoff", "direct-edit", "extensions", "host-mcp"]);
export type RelayCapability = z.infer<typeof RelayCapabilitySchema>;

export const RelayConnectorStateSchema = z.object({
  connectorId: z.string().min(1).max(256),
  relayBaseUrl: z.string().url(),
  pairingSecret: z.string().min(1).max(2048),
  pairingSecretEnv: z.string().min(1).max(128).default(DEFAULT_RELAY_PAIRING_SECRET_ENV),
  adminTokenEnv: z.string().min(1).max(128).default(DEFAULT_RELAY_ADMIN_TOKEN_ENV),
  authMode: RelayAuthModeSchema.default("bearer"),
  authGeneration: z.string().min(1).max(128).optional(),
  authorizedCapabilities: z.array(RelayCapabilitySchema).optional(),
  createdAt: z.string().optional(),
  rotatedAt: z.string().optional()
});

export type RelayConnectorState = z.infer<typeof RelayConnectorStateSchema>;
type RelayAuthMode = z.infer<typeof RelayAuthModeSchema>;

export function relayCapabilities(config: RuntimeConfig): RelayCapability[] {
  const capabilities: RelayCapability[] = ["read"];
  if (config.policy.allowExec) capabilities.push("sandbox-exec");
  if (config.codexHandoff.enabled) capabilities.push("handoff");
  if (config.safetyMode === "workspace-direct-edit") capabilities.push("direct-edit");
  if (config.extensions.enabled) {
    capabilities.push("extensions");
    if (config.extensions.hostMcpEnabled) capabilities.push("host-mcp");
  }
  return capabilities;
}

export function historicalCapabilities(config: RuntimeConfig | undefined, relay: RelayConnectorState): RelayCapability[] {
  if (config?.relay.enabled && config.server.authMode === "relay-jwt" && config.relay.relayBaseUrl === relay.relayBaseUrl &&
      config.relay.connectorId === relay.connectorId && relay.authGeneration &&
      config.server.relayJwt?.expectedAuthGeneration === relay.authGeneration) return relayCapabilities(config);
  return ["read"];
}

export function assertRelayAuth(response: Record<string, unknown>, mode: RelayAuthMode): void {
  if (response.authMode !== mode || (mode === "oauth" &&
    (typeof response.authGeneration !== "string" || !response.authGeneration.trim() || response.authGeneration.length > 128))) {
    throw new Error("Relay returned an unexpected authMode or invalid authGeneration.");
  }
}

export function rotatedCredentials(existing: RelayConnectorState, response: Record<string, unknown>): RelayConnectorState {
  assertRelayAuth(response, existing.authMode);
  if ((existing.authMode === "oauth" || Object.hasOwn(response, "authGeneration")) &&
      (response.authGeneration ?? undefined) !== existing.authGeneration) {
    throw new Error("Relay changed authGeneration during pairing secret rotation.");
  }
  return RelayConnectorStateSchema.parse({
    ...existing, pairingSecret: response.pairingSecret, rotatedAt: response.rotatedAt ?? existing.rotatedAt
  });
}

export function addsRelayCapabilities(authorized: readonly RelayCapability[], requested: readonly RelayCapability[]): boolean {
  return requested.some(capability => !authorized.includes(capability));
}
