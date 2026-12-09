import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

const send = fields => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...fields })}\n`);
// Report paths the way agy does on Windows: `/C:/...` with forward slashes.
const agentPath = file => {
  const forward = file.split(path.sep).join("/");
  return forward.startsWith("/") ? forward : `/${forward}`;
};
let promptId;
let persistentOnly, overlap, outside;
function ask(step) {
  const title = step === "read" ? "Read marker.txt" : "Append test marker to marker.txt";
  const target = outside && step === "edit" ? path.resolve("..", "outside-marker.txt") : path.resolve("marker.txt");
  const toolCall = { toolCallId: step, kind: step, title, name: `${step}_file`, locations: [{ path: agentPath(target) }],
    rawInput: step === "edit" ? { toolSummary: "Append marker" } : { Path: target } };
  if (step === "edit") {
    send({ method: "session/update", params: { sessionId: "example", update: { sessionUpdate: "tool_call", ...toolCall,
      content: [{ type: "diff", path: agentPath(target), oldText: "", newText: "approved" }] } } });
    send({ method: "session/update", params: { sessionId: "example", update: {
      sessionUpdate: "tool_call_update", toolCallId: step, status: "in_progress" } } });
  }
  send({ id: step, method: "session/request_permission", params: { sessionId: "example",
    toolCall: step === "edit" ? { toolCallId: step } : toolCall,
    options: [
      { optionId: `always-${step}`, kind: "allow_always", name: "Always" },
      ...((persistentOnly && step === "edit") ? [] : [{ optionId: `yes-${step}`, kind: "allow_once", name: "Allow once" }]),
      { optionId: `no-${step}`, kind: "reject_once", name: "Deny" }
    ] } });
}
function finish(stopReason) {
  if (promptId !== undefined) send({ id: promptId, result: { stopReason } });
  promptId = undefined;
}
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.method === "initialize") send({ id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (req.method === "session/new") send({ id: req.id, result: { sessionId: "example" } });
  if (req.method === "session/prompt") {
    promptId = req.id;
    const text = req.params.prompt.map(p => p.text ?? "").join("\n");
    persistentOnly = text.includes("persistent-only fixture");
    overlap = text.includes("overlapping fixture");
    outside = text.includes("outside edit fixture");
    if (text.includes("edit-only fixture") || outside) ask("edit");
    else {
      ask("read");
      if (overlap) ask("edit");
    }
  }
  if (promptId !== undefined && ["read", "edit"].includes(req.id)) {
    if (req.result?.outcome?.optionId !== `yes-${req.id}`) {
      finish("refusal");
    } else if (req.id === "read") {
      if (!overlap) ask("edit");
    } else {
      await fs.appendFile("marker.txt", "approved\n");
      finish("end_turn");
    }
  }
  if (req.method === "session/cancel") finish("cancelled");
}
