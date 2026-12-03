// Try a headless turn on cpa-gui/glm-5.3-flash (the desktop's default selection).
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const ZCODE = "C:/Users/feel/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs";
const cwd = join(import.meta.dirname, "ws");
mkdirSync(cwd, { recursive: true });
const child = spawn(process.execPath, [ZCODE, "app-server", "--cwd", cwd], { cwd });
let buf = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stderr.on("data", (d) => process.stderr.write("[err] " + d.split("\n")[0].slice(0, 160) + "\n"));
let nextId = 1;
const pending = new Map();
child.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && m.method) {
      const result = m.method === "session/requestRuntimePreferences"
        ? { nativeSearchEnhancementsEnabled: false }
        : m.method === "session/readReplyLanguage" ? { language: "en-US" } : {};
      child.stdin.write(JSON.stringify({ id: m.id, result }) + "\n");
      continue;
    }
    if (m.id !== undefined && pending.has(m.id)) {
      clearTimeout(pending.get(m.id).t);
      pending.get(m.id).resolve(m);
      pending.delete(m.id);
    } else if (m.method === "session/event") {
      const t = m.params?.type;
      if (t === "model.streaming" && m.params.payload?.kind === "text_delta") {
        process.stdout.write(m.params.payload.delta);
      } else if (t === "turn.completed") {
        console.log("\n[turn completed]");
      } else if (t === "turn.failed") {
        console.log("\n[turn failed]", JSON.stringify(m.params.payload?.error ?? m.params.payload).slice(0, 300));
      }
    }
  }
});
function request(method, params, timeoutMs = 90000) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(method + " timeout")), timeoutMs);
    pending.set(id, { resolve, t });
  });
}
await new Promise((r) => setTimeout(r, 4000));
try {
  const res = await request("session/create", {
    workspace: { workspacePath: cwd, workspaceKey: cwd },
    model: { providerId: "cpa-gui", modelId: "glm-5.3-flash" },
  });
  console.log("raw:", JSON.stringify(res).slice(0, 600));
  const models = res.result?.settings?.model?.available ?? [];
  const cpa = models.filter((m) => m.ref.providerId === "cpa-gui");
  console.log("session created on cpa-gui; session model:", JSON.stringify(res.result?.session?.model));
  console.log("cpa-gui models in catalog:", cpa.map((m) => m.ref.modelId).join(", ") || "none");
  await request("session/subscribe", { sessionId: res.result.session.sessionId, deliveryKind: "desktop-continuous" });
  await request("session/send", { sessionId: res.result.session.sessionId, content: "Reply with exactly: CPA-PLAN-OK" });
  await new Promise((r) => setTimeout(r, 30000));
} catch (e) {
  console.log("FAILED:", e.message);
}
child.kill();
process.exit(0);
