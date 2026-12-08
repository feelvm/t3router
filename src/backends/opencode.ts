/**
 * OpenCode backend: proxies ACP to a persistent child `opencode acp` agent
 * (official ACP registry entry). Protocol-clean — no event translation needed:
 * child `session/update` notifications are relayed with the router's session id,
 * and child client-requests (fs/terminal/permission) are relayed to the ACP
 * parent via the injected `relayToParent` hook.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { NdjsonRpc } from "../jsonrpc.ts";
import type { AcpSessionUpdate, AcpConfigOption } from "../acp/types.ts";
import { BackendError, type Backend, type BackendModel, type BackendTurn, type BackendEventHandler } from "./types.ts";
import type { OpencodeBackendConfig } from "../config.ts";

type RelayToParent = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export class OpencodeBackend implements Backend {
  readonly name = "opencode";
  private rpc: NdjsonRpc | null = null;
  private proc: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private readonly handlers = new Map<string, BackendEventHandler>();
  private catalog: BackendModel[] | null = null;
  private catalogPromise: Promise<BackendModel[]> | null = null;

  constructor(
    private readonly config: OpencodeBackendConfig,
    private readonly relayToParent: RelayToParent,
    private readonly log: (line: string) => void = () => {},
  ) {}

  async ensureStarted(): Promise<void> {
    this.starting ??= this.start();
    await this.starting;
  }

  private async start(): Promise<void> {
    const command = this.resolveCommand();
    const args = this.config.args ?? ["acp"];
    this.proc = spawn(command.file, [...command.prefixArgs, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    this.rpc = new NdjsonRpc(
      { stdin: this.proc.stdin!, stdout: this.proc.stdout! },
      "jsonrpc2",
      {
        onRequest: (req) => this.relayChildRequest(req),
        onNotification: (n) => this.handleChildNotification(n),
      },
      (line) => this.log(line),
    );
    this.proc.stderr?.setEncoding("utf8");
    this.proc.stderr?.on("data", (d: string) => {
      for (const line of d.split("\n")) if (line.trim()) this.log(`[opencode stderr] ${line.trim()}`);
    });
    this.proc.on("exit", (code) => {
      this.log(`[opencode] agent exited (code ${String(code)})`);
      this.rpc?.dispose();
      this.rpc = null;
      this.proc = null;
      this.starting = null;
      this.catalog = null;
      this.catalogPromise = null;
    });
  }

  /**
   * T3 Code's agent env may not carry the user's PATH (bun shims etc.), so
   * fall back through the common install locations before giving up.
   */
  private resolveCommand(): { file: string; prefixArgs: string[] } {
    const configured = this.config.command;
    if (configured && (configured.includes("\\") || configured.includes("/"))) {
      return { file: configured, prefixArgs: [] };
    }
    const name = configured ?? "opencode";
    const exe = process.platform === "win32" ? `${name}.exe` : name;
    const candidates = [
      join(homedir(), ".bun", "bin", exe),
      join(homedir(), ".local", "bin", exe),
      join(process.env["LOCALAPPDATA"] ?? "", "Programs", "OpenCode", exe),
      join(process.env["LOCALAPPDATA"] ?? "", "opencode", exe),
    ].filter((p) => p && p.length > 3 && existsSync(p));
    if (candidates.length > 0) return { file: candidates[0]!, prefixArgs: [] };
    // PATH lookup happens at spawn; if nothing else matched, use the shim.
    return { file: name, prefixArgs: [] };
  }

  private async relayChildRequest(req: { id: string | number; method: string; params?: unknown }) {
    // Child agent → client (i.e. T3 Code) requests. The router rewrites the
    // session id and forwards; errors propagate back to the child.
    const params = (req.params ?? {}) as Record<string, unknown>;
    try {
      const result = await this.relayToParent(req.method, params);
      return result;
    } catch (err) {
      throw err;
    }
  }

  private handleChildNotification(n: { method: string; params?: unknown }) {
    if (n.method !== "session/update") return;
    const p = n.params as { sessionId?: string; update?: AcpSessionUpdate } | undefined;
    if (!p?.sessionId || !p.update) return;
    this.handlers.get(p.sessionId)?.(p.update);
  }

  private async initChild(): Promise<void> {
    await this.ensureStarted();
    await this.rpc!.request(
      "initialize",
      {
        protocolVersion: 2,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: false,
        },
      },
      30_000,
    );
  }

  async listModels(): Promise<BackendModel[]> {
    if (this.catalog) return this.catalog;
    this.catalogPromise ??= this.fetchCatalog();
    this.catalog = await this.catalogPromise;
    return this.catalog;
  }

  private async fetchCatalog(): Promise<BackendModel[]> {
    await this.initChild();
    // A probe session materializes configOptions, which carry the model list.
    const probeCwd = mkdtempSync(join(tmpdir(), "model-router-opencode-"));
    const result = (await this.rpc!.request("session/new", { cwd: probeCwd, mcpServers: [] }, 60_000)) as {
      sessionId?: string;
      configOptions?: AcpConfigOption[];
      models?: { availableModels?: Array<{ modelId?: string; name?: string }> } | null;
    };
    const models: BackendModel[] = [];
    const modelOption = (result?.configOptions ?? []).find(
      (o) => o.type === "select" && (o.category === "model" || o.name.toLowerCase() === "model"),
    );
    if (modelOption && Array.isArray(modelOption.options)) {
      for (const opt of modelOption.options) {
        models.push({
          routerId: (opt.name || opt.value).toLowerCase(),
          name: opt.name || opt.value,
          backendModel: opt.value,
        });
      }
    } else if (result?.models?.availableModels?.length) {
      for (const m of result.models.availableModels) {
        if (m.modelId) {
          models.push({ routerId: (m.name ?? m.modelId).toLowerCase(), name: m.name ?? m.modelId, backendModel: m.modelId });
        }
      }
    }
    if (models.length === 0) {
      throw new BackendError("opencode returned no models", "opencode_empty_catalog");
    }
    return models;
  }

  async createSession(opts: { cwd: string; backendModel: string }): Promise<string> {
    await this.initChild();
    const result = (await this.rpc!.request("session/new", { cwd: opts.cwd, mcpServers: [] }, 60_000)) as {
      sessionId?: string;
    };
    if (!result?.sessionId) throw new BackendError("opencode session/new returned no sessionId");
    const sessionId = result.sessionId;
    await this.applyModel(sessionId, opts.backendModel);
    return sessionId;
  }

  /**
   * Reattach a persisted opencode session. `session/resume` restores the
   * conversation without replaying it to the parent; older children fall back
   * to `session/load` (its replay updates are dropped because no turn handler
   * is registered during resume).
   */
  async resumeSession(opts: { sessionId: string; cwd: string; backendModel: string }): Promise<void> {
    await this.initChild();
    const payload = { sessionId: opts.sessionId, cwd: opts.cwd, mcpServers: [] };
    try {
      await this.rpc!.request("session/resume", payload, 60_000);
    } catch (resumeErr) {
      try {
        await this.rpc!.request("session/load", payload, 60_000);
      } catch (loadErr) {
        throw new BackendError(
          `opencode could not resume session ${opts.sessionId}: ${
            loadErr instanceof Error ? loadErr.message : String(loadErr)
          }`,
          "opencode_resume_failed",
        );
      }
      this.log(`[opencode] session/resume unsupported; used session/load (${String(resumeErr)})`);
    }
    await this.applyModel(opts.sessionId, opts.backendModel);
  }

  async setModel(sessionId: string, backendModel: string): Promise<void> {
    await this.applyModel(sessionId, backendModel);
  }

  /** Select the model if it differs from the child's default. */
  private async applyModel(sessionId: string, backendModel: string): Promise<void> {
    try {
      await this.rpc!.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: backendModel,
      });
      return;
    } catch {
      // Child may only expose models via v1 session/set_model — try that too.
    }
    try {
      await this.rpc!.request("session/set_model", { sessionId, modelId: backendModel });
    } catch {
      this.log(`[opencode] could not select model ${backendModel}; child default stays active`);
    }
  }

  async prompt(sessionId: string, text: string, onEvent: BackendEventHandler): Promise<BackendTurn> {
    await this.ensureStarted();
    if (this.handlers.has(sessionId)) throw new BackendError("opencode session already has an active turn");
    this.handlers.set(sessionId, onEvent);
    try {
      const result = (await this.rpc!.request(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text }] as Array<{ type: string; text: string }> },
        // A tool can keep working for an arbitrary time before the prompt replies.
        null,
      )) as { stopReason?: string };
      return { stopReason: result?.stopReason ?? "end_turn" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`[opencode] prompt failed: ${message}`);
      throw err instanceof BackendError ? err : new BackendError(message, "opencode_prompt_failed");
    } finally {
      this.handlers.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    this.rpc?.notify("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    // ACP has no mandatory session close; drop the handler.
    this.handlers.delete(sessionId);
  }

  async dispose(): Promise<void> {
    this.proc?.kill();
    this.rpc?.dispose();
    this.rpc = null;
    this.proc = null;
  }
}
