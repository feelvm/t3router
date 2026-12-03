// Check which plan providers the app-server catalog exposes per surface.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const ZCODE = "C:/Users/feel/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs";
const surface = process.argv[2] ?? "terminal";
const cwd = join(import.meta.dirname, "ws");
mkdirSync(cwd, { recursive: true });

const child = spawn(process.execPath, [ZCODE, "app-server", "--cwd", cwd, "--surface", surface], { cwd });
let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (d) => { buf += d; });
child.stderr.setEncoding("utf8");
child.stderr.on("data", (d) => process.stderr.write("[err] " + d.slice(0, 200)));
let nextId = 1;
const pending = new Map();
child.stdout.on("data", () => {});
// re-parse: route responses
const origBuf = buf;
function parse() {}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function request(method, params, timeoutMs = 60000) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(method + " timeout")), timeoutMs);
    const onData = (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const m = JSON.parse(line);
          if (m.id === id && !m.method) {
            clearTimeout(t);
            child.stdout.removeListener("data", onData);
            resolve(m);
            return;
          }
        } catch {}
      }
    };
    child.stdout.on("data", onData);
  });
}

await wait(4000);
// Answer server requests generically.
child.stdout.on("data", (d) => {
  let i;
  while ((i = d.indexOf("\n")) >= 0) {}
});
const res = await request("session/create", {
  workspace: { workspacePath: cwd, workspaceKey: cwd },
}).catch((e) => ({ error: { message: e.message } }));
if (res.error) {
  console.log(`[${surface}] session/create error:`, JSON.stringify(res.error).slice(0, 200));
} else {
  const models = res.result?.settings?.model?.available ?? [];
  const providers = [...new Set(models.map((m) => m.ref.providerId))];
  console.log(`[${surface}] providers in catalog:`, providers.join(", "));
  const session = res.result?.session;
  console.log(`[${surface}] session model:`, JSON.stringify(session?.model));
}
child.kill();
process.exit(0);
