import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ZCODE = "C:/Users/feel/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs";
const surface = process.argv[2] ?? "terminal";
const cwd = join(import.meta.dirname, "ws");
mkdirSync(cwd, { recursive: true });
const child = spawn(process.execPath, [ZCODE, "app-server", "--cwd", cwd, ...(surface === "desktop" ? ["--surface", "desktop"] : [])], { cwd });
const log = [];
const write = (l) => { log.push(l); };
let buf = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stderr.on("data", (d) => write("ERR " + d.trim().slice(0, 150)));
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
  const res = await request("session/create", { workspace: { workspacePath: cwd, workspaceKey: cwd } });
  const models = res.result?.settings?.model?.available ?? [];
  const providers = [...new Set(models.map((m) => m.ref.providerId))];
  console.log(`[${surface}] catalog providers:`, providers.join(", ") || "none");
  console.log(`[${surface}] session model:`, JSON.stringify(res.result?.session?.model));
  console.log(`[${surface}] session mode surface visible in sessionId kind:`, String(res.result?.session?.sessionId).slice(0, 12));
} catch (e) {
  console.log(`[${surface}] FAILED:`, e.message);
}
writeFileSync(join(import.meta.dirname, `surface-${surface}.jsonl`), log.join("\n"));
child.kill();
process.exit(0);
