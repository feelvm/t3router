/** Switch test: one router session, two prompts on different models (backend re-route). */
import { spawn } from "node:child_process";
import { join } from "node:path";

const child = spawn(process.execPath, [join(import.meta.dirname, "..", "dist", "acp.mjs")], {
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
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && msg.method === undefined) {
      pending.get(msg.id as number)?.(msg);
      pending.delete(msg.id as number);
    } else if (msg.method === "session/update") {
      const { update } = msg.params as { update: Record<string, unknown> };
      if (update.sessionUpdate === "agent_message_chunk") {
        process.stdout.write((update.content as { text?: string }).text ?? "");
      }
    }
  }
});
function request(method: string, params?: unknown, timeoutMs = 180_000): Promise<Record<string, unknown>> {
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

await request("initialize", { protocolVersion: 2 });
const session = (await request("session/new", { cwd: join(import.meta.dirname, "..", "probe", "ws") })) as {
  sessionId: string;
};
const sid = session.sessionId;

await request("session/set_config_option", { sessionId: sid, configId: "model", value: "opencodego/glm-5.3-flash" });
process.stdout.write("\n[opencodego/glm-5.3-flash] ");
const r1 = (await request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "Reply with exactly: FROM-GLM" }] })) as { stopReason: string };
process.stdout.write(`  → ${r1.stopReason}\n`);

await request("session/set_config_option", { sessionId: sid, configId: "model", value: "opencodego/deepseek-v4.1-flash" });
process.stdout.write("\n[opencodego/deepseek-v4.1-flash] ");
const r2 = (await request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "Reply with exactly: FROM-DEEPSEEK" }] })) as { stopReason: string };
process.stdout.write(`  → ${r2.stopReason}\n`);

process.stdout.write("\nDONE\n");
child.kill();
process.exit(0);
