// Wire protocol shared between the Cloudflare Worker/Durable Object relay and
// the local runner client (src/relay/runnerClient.ts).
//
// This file is intentionally byte-for-byte duplicated at relay/src/protocol.ts
// because the Worker package builds against the Workers runtime (no Node
// builtins) while this copy builds against Node, and the two are not linked
// through a shared npm workspace. test/relayProtocolSync.test.ts fails if the
// two copies ever drift, so always edit both when changing this contract.
//
// Design choices (see docs/13-worker-relay.md for the full rationale):
// - JSON text frames with base64-encoded bodies, not a custom binary framing.
//   Payloads are JSON-RPC/SSE text, so the base64 overhead is an acceptable
//   trade for a format that is trivial to log and debug.
// - Large response bodies are split into MAX_CHUNK_BYTES pieces so one huge
//   frame cannot head-of-line block other concurrent requests sharing the
//   single WebSocket connection (e.g. an open SSE listen stream alongside a
//   POST call).
// - Keepalive is a fixed text frame, not a JSON message. The runner sends
//   KEEPALIVE_PING; the Durable Object registers it with
//   setWebSocketAutoResponse, so the runtime answers KEEPALIVE_PONG at the
//   edge WITHOUT waking the object. That is what lets an idle connector
//   hibernate (and stop accruing duration) while its socket stays open.

import { z } from "zod";

export const KEEPALIVE_PING = "mcp-repobridge:ping";
export const KEEPALIVE_PONG = "mcp-repobridge:pong";

export const RELAY_PROTOCOL_VERSION = 1;

// Headers that are connection-specific or computed by the transport layer.
// These must never be copied across the relay hop in either direction: they
// either make no sense on a new connection (Connection, Upgrade), are
// recomputed automatically by the runtime issuing the request (Host,
// Content-Length), or apply to a hop-by-hop proxy the relay does not
// implement (TE, Trailer, Proxy-Authenticate, Proxy-Authorization).
export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "te",
  "trailer",
  "proxy-authenticate",
  "proxy-authorization"
]);

export type HeaderPair = [string, string];

export function filterHeaderPairs(headers: Iterable<HeaderPair>): HeaderPair[] {
  const result: HeaderPair[] = [];
  for (const [name, value] of headers) {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase())) {
      result.push([name, value]);
    }
  }
  return result;
}

// Maximum size of a single response-chunk payload before base64 encoding.
export const MAX_CHUNK_BYTES = 262144; // 256 KiB

// Maximum request body the relay will buffer end-to-end. Kept above the
// runtime's own workspace default (1 MiB) with headroom; requests larger than
// this are rejected with 413 before a frame is ever sent to the runner.
export const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

const headerPairSchema = z.tuple([z.string().min(1), z.string()]);

export const RequestStartMessageSchema = z.object({
  type: z.literal("request-start"),
  id: z.string().min(1),
  method: z.string().min(1),
  path: z.string(),
  query: z.string(),
  headers: z.array(headerPairSchema),
  bodyBase64: z.string().nullable()
});
export type RequestStartMessage = z.infer<typeof RequestStartMessageSchema>;

export const CancelMessageSchema = z.object({
  type: z.literal("cancel"),
  id: z.string().min(1)
});
export type CancelMessage = z.infer<typeof CancelMessageSchema>;

export const HelloAckMessageSchema = z.object({
  type: z.literal("hello-ack"),
  version: z.number().int(),
  connectorId: z.string().min(1)
});
export type HelloAckMessage = z.infer<typeof HelloAckMessageSchema>;

// Messages sent from the relay (Durable Object) to the local runner.
export const RelayToRunnerMessageSchema = z.discriminatedUnion("type", [
  RequestStartMessageSchema,
  CancelMessageSchema,
  HelloAckMessageSchema
]);
export type RelayToRunnerMessage = z.infer<typeof RelayToRunnerMessageSchema>;

// The runner's identity is stored in a WebSocket attachment, which the
// runtime caps at 2 KiB, so these fields are bounded.
export const HelloMessageSchema = z.object({
  type: z.literal("hello"),
  version: z.number().int(),
  connectorId: z.string().min(1).max(128),
  runnerName: z.string().min(1).max(100),
  runnerVersion: z.string().min(1).max(100)
});
export type HelloMessage = z.infer<typeof HelloMessageSchema>;

export const ResponseHeadMessageSchema = z.object({
  type: z.literal("response-head"),
  id: z.string().min(1),
  // 1xx never reaches a client through fetch(); rejecting it here also keeps
  // a bad value from throwing inside `new Response`.
  status: z.number().int().min(200).max(599),
  statusText: z.string(),
  headers: z.array(headerPairSchema)
});
export type ResponseHeadMessage = z.infer<typeof ResponseHeadMessageSchema>;

export const ResponseChunkMessageSchema = z.object({
  type: z.literal("response-chunk"),
  id: z.string().min(1),
  dataBase64: z.string()
});
export type ResponseChunkMessage = z.infer<typeof ResponseChunkMessageSchema>;

export const ResponseEndMessageSchema = z.object({
  type: z.literal("response-end"),
  id: z.string().min(1)
});
export type ResponseEndMessage = z.infer<typeof ResponseEndMessageSchema>;

export const ResponseErrorMessageSchema = z.object({
  type: z.literal("response-error"),
  id: z.string().min(1),
  message: z.string()
});
export type ResponseErrorMessage = z.infer<typeof ResponseErrorMessageSchema>;

// Messages sent from the local runner to the relay (Durable Object).
export const RunnerToRelayMessageSchema = z.discriminatedUnion("type", [
  HelloMessageSchema,
  ResponseHeadMessageSchema,
  ResponseChunkMessageSchema,
  ResponseEndMessageSchema,
  ResponseErrorMessageSchema
]);
export type RunnerToRelayMessage = z.infer<typeof RunnerToRelayMessageSchema>;

export function parseRelayToRunnerMessage(raw: string): RelayToRunnerMessage | null {
  try {
    return RelayToRunnerMessageSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function parseRunnerToRelayMessage(raw: string): RunnerToRelayMessage | null {
  try {
    return RunnerToRelayMessageSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

// atob/btoa are used instead of Node's Buffer so this file behaves
// identically when mirrored into the Workers runtime, which has no Buffer.
export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

// Splits bytes into pieces no larger than MAX_CHUNK_BYTES, preserving order.
export function splitIntoChunks(bytes: Uint8Array, maxBytes: number = MAX_CHUNK_BYTES): Uint8Array[] {
  if (bytes.length === 0) return [];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += maxBytes) {
    chunks.push(bytes.subarray(offset, offset + maxBytes));
  }
  return chunks;
}