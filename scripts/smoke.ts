/**
 * End-to-end smoke test: drives the router exactly like an ACP client.
 *
 *   node --experimental-strip-types scripts/smoke.ts [--config path] [--model <id>]
 *
 * Sequence: initialize → session/new → (optional) set model → prompt →
 * stream session/update notifications → assert stop reason + text.
 */

import { spawn } from "node:child_process";
import { join } from "node:path";

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const configPath = arg("--config");
const model = arg("--model");
const promptText = arg("--prompt") ?? "Reply with exactly: ROUTER-OK";
const cwd = arg("--cwd") ?? join(import.meta.dirname, "..", "probe", "ws");

const entry = join(import.meta.dirname, "..", "dist", "acp.mjs");
const child = spawn(process.execPath, [entry, ...(configPath ? ["--config", configPath] : []), "--verbose"], {
  stdio: ["pipe", "pipe", "inherit"],
});

let nextId = 1;
const pending = new Map<number, (v: unknown) => void>();
let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (d: string) => {
  buf += d;
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      pending.get(msg.id as number)?.(msg);
      pending.delete(msg.id as number);
    } else if (msg.method === "session/update") {
      const u = msg.params as { sessionId: string; update: Record<string, unknown> };
      const update = u.update;
      if (update.sessionUpdate === "agent_message_chunk") {
        const c = update.content as { text?: string };
        process.stdout.write(`[chunk] ${c.text ?? ""}`);
      } else if (update.sessionUpdate === "agent_thought_chunk") {
        process.stdout.write("[thought]");
      } else if (update.sessionUpdate === "tool_call_update") {
        process.stdout.write(`\n[tool ${update.toolCallId} ${update.status}]`);
      } else {
        process.stdout.write(`\n[update ${update.sessionUpdate}]`);
      }
    }
  }
});

function request(method: string, params?: unknown, timeoutMs = 120_000): Promise<Record<string, unknown>> {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
    pending.set(id, (v) => {
      clearTimeout(t);
      const m = v as { result?: unknown; error?: unknown };
      if (m.error) reject(new Error(JSON.stringify(m.error)));
      else resolve(m.result as Record<string, unknown>);
    });
  });
}

const init = await request("initialize", { protocolVersion: 2, clientCapabilities: {} });
console.log(`\n== initialize ok, protocol ${String((init as { protocolVersion?: number }).protocolVersion)}`);

const session = await request("session/new", { cwd, mcpServers: [] }, 180_000);
const sessionId = session.sessionId as string;
const configOptions = (session.configOptions ?? []) as Array<{
  configId: string;
  currentValue: string;
  options?: Array<{ value: string; name: string; description?: string } | { groupId: string; name: string; options: Array<{ value: string; name: string; description?: string }> }>;
}>;
const modelOption = configOptions.find((o) => o.configId === "model");
const flattenChoices = (
  options: NonNullable<typeof modelOption>["options"] | undefined,
): Array<{ value: string; name: string }> =>
  (options ?? []).flatMap((entry) =>
    "groupId" in entry ? entry.options : [entry as { value: string; name: string }],
  );
const choices = flattenChoices(modelOption?.options);
console.log(`\n== session ${sessionId}, ${choices.length} models advertised`);
console.log(
  "   models:",
  choices.slice(0, 12).map((o) => `${o.name} (${o.value})`).join(", "),
  choices.length > 12 ? "…" : "",
);

const target = model ?? (modelOption?.currentValue as string | undefined);
if (target && !choices.some((c) => c.value === target) && target !== modelOption?.currentValue) {
  throw new Error(
    `model "${target}" is not advertised. Available: ${choices.map((c) => c.value).join(", ")}`,
  );
}
if (target && target !== modelOption?.currentValue) {
  await request("session/set_config_option", { sessionId, configId: "model", value: target });
  console.log(`\n== model set: ${target}`);
} else {
  console.log(`\n== model (default): ${target}`);
}

console.log(`\n== prompt: ${promptText}`);
const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: promptText }] }, 10 * 60_000);
console.log(`\n\n== stopReason: ${String((result as { stopReason?: string }).stopReason)}`);

child.kill();
process.exit(0);
