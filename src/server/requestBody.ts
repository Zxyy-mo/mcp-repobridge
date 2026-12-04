import type { IncomingMessage } from "node:http";

export class RequestBodyError extends Error {
  constructor(readonly status: 400 | 413, message: string) {
    super(message);
  }
}

export async function readJsonRequestBody(req: IncomingMessage, maxBytes: number, emptyValue?: unknown): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  // Keep the socket open long enough to send the 413 when iteration stops early.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new RequestBodyError(413, "Request body exceeds size limit.");
    chunks.push(buffer);
  }
  if (total === 0) return emptyValue;
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
  } catch {
    throw new RequestBodyError(400, "Invalid JSON request body.");
  }
}
