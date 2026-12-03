#!/usr/bin/env node
/**
 * Entrypoint: run the Model Router as an ACP agent over stdio.
 *
 * Usage:
 *   node acp.mjs [--config <path>] [--log <path>] [--verbose]
 *
 * Default config path: $MODEL_ROUTER_CONFIG, else ~/.model-router/router.json.
 * Logging goes to stderr (T3 Code captures agent stderr separately) and
 * optionally to a file via --log.
 */

import { appendFileSync, mkdirSync, statSync, truncateSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { NdjsonRpc } from "../jsonrpc.ts";
import { ModelRouter } from "../router.ts";
import { createAgentHandler } from "../acp/agent.ts";

function argValue(flag: string): string | undefined {
  const argv = process.argv;
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

const verbose = process.argv.includes("--verbose") || process.env["MODEL_ROUTER_VERBOSE"] === "1";
// Always keep a file log — it is the primary diagnostic when turns fail inside
// T3 Code, whose captured stderr is not easily inspectable.
const logPath = argValue("--log") ?? process.env["MODEL_ROUTER_LOG"] ?? join(homedir(), ".model-router", "router.log");
try {
  mkdirSync(join(logPath, ".."), { recursive: true });
  if (statSync(logPath).size > 2_000_000) truncateSync(logPath);
} catch {
  // Ignore malformed log paths; stderr still gets everything.
}

const log = (line: string) => {
  const stamped = `${new Date().toISOString()} ${line}`;
  if (verbose) process.stderr.write(stamped + "\n");
  try {
    appendFileSync(logPath, stamped + "\n");
  } catch {
    // Never crash the agent over logging.
  }
};

// For our own stdio: we READ from process.stdin and WRITE to process.stdout.
const rpc = new NdjsonRpc(
  {
    stdin: process.stdout,
    stdout: process.stdin,
    on: (event, listener) => process.on(event as "exit", listener as () => void),
  },
  "jsonrpc2",
  { onRequest: async () => ({}), onNotification: () => {} },
  (l) => log(`[wire] ${l}`),
);
const configPath = argValue("--config");
const router = new ModelRouter(rpc, configPath, log);
const handler = createAgentHandler(rpc, router);
rpc.setHandler(handler);

process.on("SIGINT", () => {
  void router.dispose().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void router.dispose().finally(() => process.exit(0));
});

log("[router] model-router ACP agent started");
