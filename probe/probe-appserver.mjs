// Live probe of the ZCode Protocol app-server.
// Usage: node probe-appserver.mjs [modelId]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ZCODE = "C:/Users/feel/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs";
const cwd = join(import.meta.dirname, "ws");
mkdirSync(cwd, { recursive: true });

const modelId = process.argv[2] ?? "GLM-5.3-Flash";
const child = spawn(process.execPath, [ZCODE, "app-server", "--cwd", cwd], { cwd });
const log = [];
const write = (line) => {
  log.push(line);
  process.stdout.write(line + "\n");
};
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
let buf = "";
child.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) write("<< " + line.slice(0, 3000));
  }
});
child.stderr.on("data", (d) => write("ERR " + d.trim().slice(0, 800)));

let nextId = 1;
const pending = new Map();
function request(method, params) {
  const id = nextId++;
  const msg = JSON.stringify({ id, method, params });
  write(">> " + msg.slice(0, 1500));
  child.stdin.write(msg + "\n");
  return new Promise((resolve) => {
    pending.set(id, { resolve, timer: setTimeout(() => { pending.delete(id); resolve(undefined); }, 60000) });
  });
}

// Route responses to pending map; dump notifications raw.
const origWrite = write;
child.stdout.on("data", () => {}); // parsed above; response routing done in parse loop below

// Parse loop with response routing:
let buf2 = "";
child.stdout.removeAllListeners("data");
child.stdout.on("data", (d) => {
  buf2 += d;
  let i;
  while ((i = buf2.indexOf("\n")) >= 0) {
    const line = buf2.slice(0, i).trim();
    buf2 = buf2.slice(i + 1);
    if (!line) continue;
    origWrite("<< " + line.slice(0, 3000));
    try {
      const msg = JSON.parse(line);
      // Server→client requests carry a string id like "server-N" and a method.
      if (msg.id !== undefined && msg.method) {
        const result =
          msg.method === "session/requestRuntimePreferences"
            ? { nativeSearchEnhancementsEnabled: false }
            : msg.method === "session/readReplyLanguage"
              ? { language: "en-US" }
              : {};
        const resp = JSON.stringify({ id: msg.id, result });
        origWrite(">> " + resp);
        child.stdin.write(resp + "\n");
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    } catch { /* non-JSON line */ }
  }
});

await new Promise((r) => setTimeout(r, 4000)); // let startup settle

const createRes = await request("session/create", {
  workspace: { workspacePath: cwd, workspaceKey: cwd },
  model: { providerId: "zai-api", modelId, options: { reasoningLevel: process.argv[3] ?? "max" } },
});
const sessionId =
  createRes?.result?.sessionId ??
  createRes?.result?.session?.sessionId ??
  createRes?.result?.value?.sessionId;
write("## sessionId = " + sessionId);
if (!sessionId) {
  write("## no sessionId; aborting");
  child.kill();
  process.exit(1);
}

const subRes = await request("session/subscribe", {
  sessionId,
  deliveryKind: "desktop-continuous",
  includeSnapshot: true,
});
write("## subscribe result = " + JSON.stringify(subRes?.result ?? subRes?.error).slice(0, 500));

const sendRes = await request("session/send", {
  sessionId,
  content: "Reply with exactly: OK",
  modelSelection: { providerId: "zai-api", modelId, options: { reasoningLevel: process.argv[3] ?? "max" } },
});
write("## send result = " + JSON.stringify(sendRes?.result ?? sendRes?.error).slice(0, 800));

// Collect events for up to 90s; stop after quiet period once we saw a terminal event.
const start = Date.now();
let sawTerminal = false;
let lastData = Date.now();
child.stdout.on("data", () => { lastData = Date.now(); });
const stopCheck = setInterval(() => {
  const all = log.join("\n");
  if (/turn\.(completed|failed)|turn\.ended|"stopReason"|turnEnd/.test(all)) sawTerminal = true;
  if ((sawTerminal && Date.now() - lastData > 3000) || Date.now() - start > 120000) {
    clearInterval(stopCheck);
    writeFileSync(join(import.meta.dirname, `appserver-events-${modelId}.jsonl`), log.join("\n"));
    write("## done, events written");
    child.kill();
    process.exit(0);
  }
}, 1000);
