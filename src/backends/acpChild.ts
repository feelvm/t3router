/**
 * Generic ACP child-process backend: spawns a CLI that speaks ACP over stdio,
 * relays its `session/update` notifications to the parent client (T3 Code),
 * forwards the child's client-requests (fs/terminal/permission) upward, and
 * discovers models from a probe session.
 *
 * OpenCode (`opencode acp`) and Antigravity (`agy acp`) are thin configurations
 * of this class.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NdjsonRpc } from "../jsonrpc.ts";
import type { AcpConfigOption, AcpSessionUpdate } from "../acp/types.ts";
import { modelId } from "../modelNames.ts";
import { BackendError, type Backend, type BackendModel, type BackendTurn, type BackendEventHandler } from "./types.ts";

type RelayToParent = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Children on the ACP v2 wire use `configId`; some v1 agents answer with `id`. */
type ChildConfigOption = AcpConfigOption & { id?: string };

function configOptionId(option: ChildConfigOption | undefined): string {
  return option?.configId ?? option?.id ?? "";
}

function selectOptionChoices(
  option: ChildConfigOption | undefined,
): Array<{ value: string; name: string }> {
  if (!option || option.type !== "select" || !option.options) return [];
  const choices: Array<{ value: string; name: string }> = [];
  const entries = option.options as ReadonlyArray<
    { value: string; name: string } | { options: ReadonlyArray<{ value: string; name: string }> }
  >;
  for (const entry of entries) {
    if ("options" in entry) {
      for (const child of entry.options) choices.push({ value: child.value, name: child.name });
    } else {
      choices.push({ value: entry.value, name: entry.name });
    }
  }
  return choices;
}

function selectOptionValues(option: ChildConfigOption | undefined): string[] {
  return selectOptionChoices(option).map((choice) => choice.value);
}

export interface AcpChildSettings {
  /** Backend name used by routing and config. */
  name: string;
  /** Command that speaks ACP (defaults to the backend name). */
  command?: string;
  /** Args passed to the command (defaults to ["acp"]). */
  args?: string[];
  /** Filesystem candidates to probe when PATH lacks the launcher. */
  commandCandidates: (exe: string) => string[];
  /** Where the model catalog lives in `session/new` (default "config-option"). */
  catalogSource?: "config-option" | "available-models";
  /** Which ACP call selects the model first (default "config-option"). */
  modelSelection?: "config-option" | "set-model";
  /** Fail model selection instead of silently keeping the child default. */
  strictModelSelection?: boolean;
  /** Advertise these even when the harness does not list them (imported models). */
  importedModels?: BackendModel[];
  /**
   * Drop the child's `config_option_update` notifications. Their ids/values
   * are the child's own (not the router's model ids), so forwarding them would
   * show wrong choices in the client picker.
   */
  filterConfigOptionUpdates?: boolean;
}

export class AcpChildBackend implements Backend {
  readonly name: string;
  private rpc: NdjsonRpc | null = null;
  private proc: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private readonly handlers = new Map<string, BackendEventHandler>();
  private catalog: BackendModel[] | null = null;
  private catalogPromise: Promise<BackendModel[]> | null = null;
  /** Child config id for its reasoning selector (OpenCode: "effort"). */
  private reasoningConfigId: string | null = null;

  constructor(
    private readonly settings: AcpChildSettings,
    private readonly relayToParent: RelayToParent,
    private readonly log: (line: string) => void = () => {},
  ) {
    this.name = settings.name;
  }

  async ensureStarted(): Promise<void> {
    this.starting ??= this.start();
    await this.starting;
  }

  private async start(): Promise<void> {
    const command = this.resolveCommand();
    const args = this.settings.args ?? ["acp"];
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
      for (const line of d.split("\n")) if (line.trim()) this.log(`[${this.name} stderr] ${line.trim()}`);
    });
    this.proc.on("exit", (code) => {
      this.log(`[${this.name}] agent exited (code ${String(code)})`);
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
    const configured = this.settings.command;
    if (configured && (configured.includes("\\") || configured.includes("/"))) {
      return { file: configured, prefixArgs: [] };
    }
    const name = configured ?? this.name;
    const exe = process.platform === "win32" ? `${name}.exe` : name;
    const candidates = this.settings.commandCandidates(exe).filter((p) => p && p.length > 3 && existsSync(p));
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
    if (this.settings.filterConfigOptionUpdates && p.update.sessionUpdate === "config_option_update") return;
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

  /** Remember the child's reasoning selector so prompts can set its effort. */
  private captureReasoningOption(value: unknown): void {
    const configOptions = (value as { configOptions?: unknown } | undefined)?.configOptions;
    if (!Array.isArray(configOptions)) return;
    for (const option of configOptions as ChildConfigOption[]) {
      if (option?.type === "select" && option.category === "thought_level") {
        const id = configOptionId(option);
        if (id) this.reasoningConfigId = id;
      }
    }
  }

  /** Per-model reasoning levels from the child's current config options. */
  private reasoningLevelsFrom(value: unknown): Pick<BackendModel, "reasoningLevels" | "defaultReasoningLevel"> {
    const configOptions = (value as { configOptions?: unknown } | undefined)?.configOptions;
    if (!Array.isArray(configOptions)) return {};
    const option = (configOptions as ChildConfigOption[]).find(
      (candidate) =>
        candidate?.type === "select" &&
        (candidate.category === "thought_level" ||
          (this.reasoningConfigId !== null && configOptionId(candidate) === this.reasoningConfigId)),
    );
    // Hide non-choices: "none" turns reasoning off and "default" defers to the
    // provider. The router defaults to the strongest concrete level instead.
    const levels = selectOptionValues(option).filter(
      (level) => level.toLowerCase() !== "none" && level.toLowerCase() !== "default",
    );
    if (levels.length === 0) return {};
    const defaultLevel = levels.find((level) => level.toLowerCase() === "max") ?? levels[levels.length - 1];
    return {
      reasoningLevels: levels,
      ...(defaultLevel === undefined ? {} : { defaultReasoningLevel: defaultLevel }),
    };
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
    const probeCwd = mkdtempSync(join(tmpdir(), `model-router-${this.name}-`));
    const result = (await this.rpc!.request("session/new", { cwd: probeCwd, mcpServers: [] }, 60_000)) as {
      sessionId?: string;
      configOptions?: AcpConfigOption[];
      models?: { availableModels?: Array<{ modelId?: string; name?: string }> } | null;
    };
    this.captureReasoningOption(result);
    const configOptions = (result?.configOptions ?? []) as ChildConfigOption[];
    const models: BackendModel[] = [];
    const available = result?.models?.availableModels ?? [];
    if (this.settings.catalogSource === "available-models" && available.length > 0) {
      for (const m of available) {
        if (m.modelId) {
          models.push({
            routerId: modelId(this.name, m.modelId),
            name: m.name ?? m.modelId,
            backendModel: m.modelId,
          });
        }
      }
    } else {
      const modelOption = configOptions.find(
        (o) => o.type === "select" && (o.category === "model" || o.name.toLowerCase() === "model"),
      );
      const modelChoices = selectOptionChoices(modelOption);
      const reasoningOption = configOptions.find(
        (o) => o.type === "select" && o.category === "thought_level",
      );
      const modelConfigId = configOptionId(modelOption) || "model";
      const originalModel = typeof modelOption?.currentValue === "string" ? modelOption.currentValue : undefined;
      let selectedModel = originalModel;
      if (modelChoices.length > 0) {
        for (const choice of modelChoices) {
          // The child reports effort levels for the currently selected model only,
          // so switch through each model to learn its own levels.
          let optionsForModel: unknown = result;
          if (
            reasoningOption &&
            result.sessionId &&
            originalModel !== undefined &&
            choice.value !== originalModel
          ) {
            try {
              const switched = await this.rpc!.request(
                "session/set_config_option",
                { sessionId: result.sessionId, configId: modelConfigId, value: choice.value },
                15_000,
              );
              this.captureReasoningOption(switched);
              optionsForModel = switched;
              selectedModel = choice.value;
            } catch (err) {
              this.log(
                `[${this.name}] could not probe reasoning levels for ${choice.value}: ${String(err)}`,
              );
            }
          }
          models.push({
            routerId: modelId(this.name, choice.value),
            name: choice.name || choice.value,
            backendModel: choice.value,
            ...this.reasoningLevelsFrom(optionsForModel),
          });
        }
        // Some children persist the last selected model; leave the probe as it started.
        if (reasoningOption && result.sessionId && originalModel !== undefined && selectedModel !== originalModel) {
          try {
            await this.rpc!.request(
              "session/set_config_option",
              { sessionId: result.sessionId, configId: modelConfigId, value: originalModel },
              15_000,
            );
          } catch {
            // Probe-session cleanup only.
          }
        }
      } else if (available.length > 0) {
        for (const m of available) {
          if (m.modelId) {
            models.push({ routerId: modelId(this.name, m.modelId), name: m.name ?? m.modelId, backendModel: m.modelId });
          }
        }
      }
    }
    for (const imported of this.settings.importedModels ?? []) {
      if (!models.some((m) => m.routerId === imported.routerId)) models.push(imported);
    }
    if (models.length === 0) {
      throw new BackendError(`${this.name} returned no models`, `${this.name}_empty_catalog`);
    }
    return models;
  }

  async createSession(opts: { cwd: string; backendModel: string }): Promise<string> {
    await this.initChild();
    const result = (await this.rpc!.request("session/new", { cwd: opts.cwd, mcpServers: [] }, 60_000)) as {
      sessionId?: string;
      configOptions?: AcpConfigOption[];
    };
    if (!result?.sessionId) throw new BackendError(`${this.name} session/new returned no sessionId`);
    this.captureReasoningOption(result);
    const sessionId = result.sessionId;
    await this.applyModel(sessionId, opts.backendModel);
    return sessionId;
  }

  /**
   * Reattach a persisted child session. `session/resume` restores the
   * conversation without replaying it to the parent; older children fall back
   * to `session/load` (its replay updates are dropped because no turn handler
   * is registered during resume).
   */
  async resumeSession(opts: { sessionId: string; cwd: string; backendModel: string }): Promise<void> {
    await this.initChild();
    const payload = { sessionId: opts.sessionId, cwd: opts.cwd, mcpServers: [] };
    try {
      const resumed = await this.rpc!.request("session/resume", payload, 60_000);
      this.captureReasoningOption(resumed);
    } catch (resumeErr) {
      try {
        const loaded = await this.rpc!.request("session/load", payload, 60_000);
        this.captureReasoningOption(loaded);
      } catch (loadErr) {
        throw new BackendError(
          `${this.name} could not resume session ${opts.sessionId}: ${
            loadErr instanceof Error ? loadErr.message : String(loadErr)
          }`,
          `${this.name}_resume_failed`,
        );
      }
      this.log(`[${this.name}] session/resume unsupported; used session/load (${String(resumeErr)})`);
    }
    await this.applyModel(opts.sessionId, opts.backendModel);
  }

  async setModel(sessionId: string, backendModel: string): Promise<void> {
    await this.applyModel(sessionId, backendModel);
  }

  /** Select the model if it differs from the child's default. */
  protected async applyModel(sessionId: string, backendModel: string): Promise<void> {
    const selectViaConfigOption = async () => {
      const result = await this.rpc!.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: backendModel,
      });
      this.captureReasoningOption(result);
    };
    const selectViaSetModel = async () => {
      const result = await this.rpc!.request("session/set_model", { sessionId, modelId: backendModel });
      this.captureReasoningOption(result);
    };
    const attempts =
      this.settings.modelSelection === "set-model"
        ? [selectViaSetModel, selectViaConfigOption]
        : [selectViaConfigOption, selectViaSetModel];
    let lastError: unknown;
    for (const attempt of attempts) {
      try {
        await attempt();
        return;
      } catch (err) {
        lastError = err;
      }
    }
    const message = `${this.name} could not select model ${backendModel}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`;
    if (this.settings.strictModelSelection) throw new BackendError(message, `${this.name}_model_selection_failed`);
    this.log(`${message}; child default stays active`);
  }

  async prompt(
    sessionId: string,
    text: string,
    onEvent: BackendEventHandler,
    opts?: { reasoningLevel?: string },
  ): Promise<BackendTurn> {
    await this.ensureStarted();
    if (this.handlers.has(sessionId)) throw new BackendError(`${this.name} session already has an active turn`);
    this.handlers.set(sessionId, onEvent);
    try {
      const reasoningLevel = opts?.reasoningLevel?.trim();
      if (reasoningLevel && this.reasoningConfigId) {
        try {
          const applied = await this.rpc!.request(
            "session/set_config_option",
            { sessionId, configId: this.reasoningConfigId, value: reasoningLevel },
            30_000,
          );
          this.captureReasoningOption(applied);
        } catch (err) {
          // The turn still runs at the child's default; surface the reason in the log.
          this.log(
            `[${this.name}] reasoning level "${reasoningLevel}" not applied: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      const result = (await this.rpc!.request(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text }] as Array<{ type: string; text: string }> },
        // A tool can keep working for an arbitrary time before the prompt replies.
        null,
      )) as { stopReason?: string };
      return { stopReason: result?.stopReason ?? "end_turn" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`[${this.name}] prompt failed: ${message}`);
      throw err instanceof BackendError ? err : new BackendError(message, `${this.name}_prompt_failed`);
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
