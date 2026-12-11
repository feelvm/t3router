/**
 * ZCode backend: drives the ZCode Protocol app-server (`zcode app-server`),
 * the same stdio protocol the ZCode desktop app uses. Verified against
 * zcode 0.18.0 / app protocol v1.
 *
 * Wire dialect: bare `{id, method, params}` (JSON-RPC without the "jsonrpc"
 * field — the server's strict decoder rejects it).
 *
 * Key protocol facts (probed live):
 *  - `session/create` {workspace:{workspacePath, workspaceKey}, model?, mode?}
 *    → result.session.sessionId + result.settings.model.available (the catalog).
 *  - GLM models on the zai-api provider require options.reasoningLevel.
 *  - `session/send` {sessionId, content, modelSelection?} → {accepted} and the
 *    turn streams as `session/event` notifications after `session/subscribe`.
 *  - The server issues client requests mid-flight (runtime preferences,
 *    reply language, plugin auth headers) that must be answered.
 *  - Event types: session.titleUpdated, session.updated, turn.started,
 *    model.streaming (kind: text_delta | reasoning_delta), tool.updated
 *    (kinds: scheduled | started | progress | result | error | batch | raw),
 *    turn.completed, turn.failed, permission.requested, part.*, message.*.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { NdjsonRpc } from "../jsonrpc.ts";
import type { AcpSessionUpdate, AcpContentBlock } from "../acp/types.ts";
import {
  BackendError,
  type Backend,
  type BackendModel,
  type BackendTurn,
  type BackendEventHandler,
} from "./types.ts";
import type { ZcodeBackendConfig } from "../config.ts";
import { DEFAULT_ZCODE_CLI } from "../config.ts";
import { modelId } from "../modelNames.ts";

interface ZcodeCatalogEntry {
  ref: { providerId: string; modelId: string };
  label: string;
  providerLabel?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: { levels?: Array<{ value: string }>; defaultLevel?: string };
  properties?: { inputFormat?: { supportsText?: boolean; supportsImage?: boolean } };
}

interface ZcodePendingTurn {
  resolve: (turn: BackendTurn) => void;
  reject: (err: Error) => void;
  onEvent: BackendEventHandler;
  idleTimer?: NodeJS.Timeout;
}

interface ZcodeSessionState {
  sessionId: string;
  /** Backend model ref ("providerId/modelId") this session was created with. */
  modelRef: string;
  /** Resolved reasoning level for the session's model. */
  reasoningLevel?: string;
  /** Last seen context window size, for usage_update's `size`. */
  contextWindow?: number;
  /** Pending prompt resolver (one active turn per session). */
  pendingTurn?: ZcodePendingTurn;
  cancelled?: boolean;
}

/** A turn with no app-server events for this long is treated as failed. */
export const ZCODE_TURN_IDLE_TIMEOUT_MS = 10 * 60_000;

export type ZcodeTurnCompletion =
  | { type: "stop"; stopReason: "end_turn" | "cancelled" | "max_turn_requests" }
  | { type: "error"; code: string; message: string };

/**
 * `turn.completed` carries a resultType. Only `success` (and absent, for old
 * builds) means the turn actually finished cleanly; budget/turn/tool limits
 * and execution errors must reach the client as failures, not `end_turn`.
 */
export function interpretTurnCompleted(payload: Record<string, unknown>): ZcodeTurnCompletion {
  const resultType = typeof payload.resultType === "string" ? payload.resultType : "success";
  switch (resultType) {
    case "success":
      return { type: "stop", stopReason: "end_turn" };
    case "cancelled":
      return { type: "stop", stopReason: "cancelled" };
    case "error_max_turns":
      return { type: "stop", stopReason: "max_turn_requests" };
    default: {
      const response = typeof payload.response === "string" ? payload.response.trim() : "";
      return {
        type: "error",
        code: `zcode_${resultType}`,
        message: response || `ZCode ended the turn with ${resultType}`,
      };
    }
  }
}

export class ZcodeBackend implements Backend {
  readonly name = "zcode";
  private rpc: NdjsonRpc | null = null;
  private proc: ChildProcess | null = null;
  private readonly sessions = new Map<string, ZcodeSessionState>();
  private catalog: BackendModel[] | null = null;
  private catalogPromise: Promise<BackendModel[]> | null = null;
  private starting: Promise<void> | null = null;

  constructor(
    private readonly config: ZcodeBackendConfig,
    private readonly workspaceDir: string,
    private readonly log: (line: string) => void = () => {},
  ) {}

  async ensureStarted(): Promise<void> {
    this.starting ??= this.start();
    await this.starting;
  }

  private async start(): Promise<void> {
    mkdirSync(this.workspaceDir, { recursive: true });
    // T3 Code runs this agent under Electron with ELECTRON_RUN_AS_NODE=1, so
    // process.execPath is the Electron binary — re-flag it for our child.
    const node = this.config.nodePath ?? process.execPath;
    const env = { ...process.env };
    if (process.versions.electron !== undefined || env["ELECTRON_RUN_AS_NODE"] === "1") {
      env["ELECTRON_RUN_AS_NODE"] = "1";
    }
    const cliPath = this.config.cliPath ?? DEFAULT_ZCODE_CLI;
    ensureBuiltinProviderConfig(cliPath);
    this.proc = spawn(node, [cliPath, "app-server", "--cwd", this.workspaceDir], {
      cwd: this.workspaceDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.rpc = new NdjsonRpc(
      { stdin: this.proc.stdin!, stdout: this.proc.stdout! },
      "plain",
      {
        onRequest: (req) => this.answerServerRequest(req.method),
        onNotification: (n) => this.handleNotification(n.method, n.params),
      },
      (line) => this.log(line),
    );
    this.proc.stderr?.setEncoding("utf8");
    this.proc.stderr?.on("data", (d: string) => {
      for (const line of d.split("\n")) if (line.trim()) this.log(`[zcode stderr] ${line.trim()}`);
    });
    this.proc.on("exit", (code) => {
      this.log(`[zcode] app-server exited (code ${String(code)})`);
      this.rpc?.dispose();
      this.rpc = null;
      this.proc = null;
      this.starting = null;
      for (const [, state] of this.sessions) {
        const pending = state.pendingTurn;
        if (!pending) continue;
        state.pendingTurn = undefined;
        this.clearTurnIdleTimeout(pending);
        pending.reject(new BackendError("zcode app-server exited mid-turn", "zcode_server_exited"));
      }
    });
  }

  private async answerServerRequest(method: string): Promise<unknown> {
    switch (method) {
      case "session/requestRuntimePreferences":
        return { nativeSearchEnhancementsEnabled: false };
      case "session/readReplyLanguage":
        return { language: "en-US" };
      // Plugin/MCP auth headers and similar probes: empty object is accepted.
      default:
        return {};
    }
  }

  private handleNotification(method: string, params: unknown) {
    if (method !== "session/event" || !params || typeof params !== "object") return;
    const p = params as {
      sessionId?: string;
      type?: string;
      payload?: Record<string, unknown>;
    };
    if (!p.sessionId || !p.type) return;
    const state = this.sessions.get(p.sessionId);
    const pending = state?.pendingTurn;
    if (!state || !pending) return;
    const emit = pending.onEvent;
    // Any event proves the turn is still alive; reset the stall watchdog.
    this.armTurnIdleTimeout(state);

    switch (p.type) {
      case "session.updated": {
        const contextWindow = p.payload?.contextWindow;
        if (typeof contextWindow === "number" && contextWindow > 0) {
          state.contextWindow = contextWindow;
        }
        return;
      }
      case "model.streaming": {
        const kind = p.payload?.kind;
        const delta = typeof p.payload?.delta === "string" ? p.payload.delta : "";
        if (!delta) return;
        if (kind === "text_delta") {
          const chunk: AcpContentBlock = { type: "text", text: delta };
          emit({ sessionUpdate: "agent_message_chunk", content: chunk });
        } else if (kind === "reasoning_delta") {
          const chunk: AcpContentBlock = { type: "text", text: delta };
          emit({ sessionUpdate: "agent_thought_chunk", content: chunk });
        } else if (kind === "error") {
          this.failTurn(state, pending, new BackendError(delta, "zcode_stream_error"));
        }
        return;
      }
      case "tool.updated": {
        emit(mapToolUpdate(p.payload ?? {}));
        return;
      }
      case "turn.completed": {
        const completion = interpretTurnCompleted(p.payload ?? {});
        // Context gauge: totalTokens so far against the model's context window.
        const usage = p.payload?.usage as
          | { totalTokens?: number; inputTokens?: number; outputTokens?: number }
          | undefined;
        const used =
          usage?.totalTokens ??
          ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) || undefined);
        if (used !== undefined && (state.contextWindow ?? 0) > 0) {
          emit({ sessionUpdate: "usage_update", used, size: state.contextWindow! });
        }
        if (completion.type === "error") {
          this.log(`[zcode] turn failed (${completion.code}): ${completion.message}`);
          this.failTurn(state, pending, new BackendError(completion.message, completion.code));
          return;
        }
        this.finishTurn(state, pending, completion.stopReason);
        return;
      }
      case "turn.failed": {
        // payload.error is {type, message, stack?}; older shapes may carry strings.
        const err = p.payload?.error as { message?: string } | string | undefined;
        const msg =
          (typeof err === "object" && err?.message) ||
          (p.payload?.errorMessage as string | undefined) ||
          (typeof err === "string" && err) ||
          "zcode turn failed";
        this.log(`[zcode] turn.failed: ${msg}`);
        this.failTurn(state, pending, new BackendError(msg, "zcode_turn_failed"));
        return;
      }
      case "session.closed": {
        this.log("[zcode] session closed mid-turn");
        this.failTurn(
          state,
          pending,
          new BackendError("ZCode session closed before the turn finished", "zcode_session_closed"),
        );
        return;
      }
      case "session/lifecycle/changed": {
        const lifecycle = p.payload?.state;
        if (lifecycle !== "faulted" && lifecycle !== "stopping" && lifecycle !== "unloaded") return;
        const lastError = p.payload?.lastError as { message?: string } | undefined;
        const msg = lastError?.message ?? `ZCode session became ${lifecycle} mid-turn`;
        this.log(`[zcode] lifecycle ${lifecycle}: ${msg}`);
        this.failTurn(state, pending, new BackendError(msg, "zcode_session_unavailable"));
        return;
      }
      default:
        return;
    }
  }

  private finishTurn(state: ZcodeSessionState, pending: ZcodePendingTurn, stopReason: string): void {
    if (state.pendingTurn === pending) state.pendingTurn = undefined;
    this.clearTurnIdleTimeout(pending);
    pending.resolve({ stopReason });
  }

  private failTurn(state: ZcodeSessionState, pending: ZcodePendingTurn, error: Error): void {
    if (state.pendingTurn === pending) state.pendingTurn = undefined;
    this.clearTurnIdleTimeout(pending);
    if (state.cancelled) pending.resolve({ stopReason: "cancelled" });
    else pending.reject(error);
  }

  private clearTurnIdleTimeout(pending: ZcodePendingTurn): void {
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
      pending.idleTimer = undefined;
    }
  }

  private armTurnIdleTimeout(state: ZcodeSessionState): void {
    const pending = state.pendingTurn;
    if (!pending) return;
    this.clearTurnIdleTimeout(pending);
    const timeoutMs = this.config.turnIdleTimeoutMs ?? ZCODE_TURN_IDLE_TIMEOUT_MS;
    pending.idleTimer = setTimeout(() => {
      if (state.pendingTurn !== pending) return;
      const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
      this.log(`[zcode] turn stalled (no events for ${timeoutMs}ms, session ${state.sessionId})`);
      this.failTurn(
        state,
        pending,
        new BackendError(
          `ZCode stopped responding for ${minutes} minute(s). The provider may be out of usage or the request stalled.`,
          "zcode_turn_stalled",
        ),
      );
    }, timeoutMs);
    pending.idleTimer.unref?.();
  }

  async listModels(): Promise<BackendModel[]> {
    if (this.catalog) return this.catalog;
    this.catalogPromise ??= this.fetchCatalog();
    this.catalog = await this.catalogPromise;
    return this.catalog;
  }

  private async fetchCatalog(): Promise<BackendModel[]> {
    await this.ensureStarted();
    // A throwaway session materializes the runtime and returns the model catalog.
    // Uses a dedicated probe workspace so it stays out of user projects.
    const probeDir = join(this.workspaceDir, "catalog-probe");
    mkdirSync(probeDir, { recursive: true });
    const result = (await this.rpc!.request("session/create", {
      workspace: { workspacePath: probeDir, workspaceKey: probeDir },
    })) as {
      session?: { sessionId?: string };
      settings?: { model?: { available?: ZcodeCatalogEntry[] } };
    };
    const sessionId = result?.session?.sessionId;
    const available = result?.settings?.model?.available ?? [];
    const filtered = this.config.providers?.length
      ? available.filter((e) => this.config.providers!.includes(e.ref.providerId))
      : available;
    const models: BackendModel[] = filtered.map((e) => ({
      routerId: modelId("zcode", `${e.ref.providerId}/${e.ref.modelId}`),
      name: e.label,
      backendModel: `${e.ref.providerId}/${e.ref.modelId}`,
      contextWindow: e.contextWindow,
      maxOutputTokens: e.maxOutputTokens,
      reasoningLevels: e.reasoning?.levels?.map((l) => l.value),
      defaultReasoningLevel: e.reasoning?.defaultLevel,
    }));
    if (sessionId) {
      // Discard the probe session; keep the runtime warm.
      void this.rpc!.request("session/close", { sessionId }).catch(() => {});
    }
    if (models.length === 0) {
      throw new BackendError("zcode returned an empty model catalog", "zcode_empty_catalog");
    }
    return models;
  }

  async createSession(opts: { cwd: string; backendModel: string }): Promise<string> {
    await this.ensureStarted();
    // Routing may pass a bare id through (rule hit without catalog match).
    // Resolve it against the backend catalog by exact id or suffix.
    let ref = opts.backendModel;
    if (!ref.includes("/")) {
      const wanted = ref.toLowerCase();
      const match = (await this.listModels()).find(
        (m) =>
          m.routerId === wanted ||
          m.backendModel.toLowerCase().endsWith(`/${wanted}`),
      );
      if (!match) throw new BackendError(`zcode has no model "${ref}"`);
      ref = match.backendModel;
    }
    const slash = ref.indexOf("/");
    const providerId = ref.slice(0, slash);
    const modelId = ref.slice(slash + 1);

    // Reasoning level: zai-api models reject absent levels; use the configured
    // level when the catalog offers it, else the model's own default.
    const catalogEntry = (await this.listModels()).find((m) => m.backendModel === opts.backendModel);
    void catalogEntry;
    const reasoningLevel = this.config.reasoningLevel ?? "max";

    const result = (await this.rpc!.request("session/create", {
      workspace: { workspacePath: opts.cwd, workspaceKey: opts.cwd },
      model: { providerId, modelId, options: { reasoningLevel: reasoningLevel ?? "max" } },
      mode: this.config.mode ?? "yolo",
    })) as {
      session?: { sessionId?: string; model?: { providerId?: string; modelId?: string } };
      settings?: { model?: { available?: ZcodeCatalogEntry[] } };
    };
    const sessionId = result?.session?.sessionId;
    if (!sessionId) throw new BackendError("zcode session/create returned no sessionId");
    this.sessions.set(sessionId, { sessionId, modelRef: opts.backendModel, reasoningLevel });

    // Keep the catalog fresh if the probe never ran (createSession before listModels).
    this.absorbCatalog(result?.settings?.model?.available);
    return sessionId;
  }

  /**
   * Reattach a persisted zcode session. The app-server restores the session
   * (including its message history) from its own session store, so subsequent
   * prompts continue the same conversation.
   */
  async resumeSession(opts: { sessionId: string; cwd: string; backendModel: string }): Promise<void> {
    await this.ensureStarted();
    const result = (await this.rpc!.request("session/resume", { sessionId: opts.sessionId })) as {
      settings?: { model?: { available?: ZcodeCatalogEntry[] } };
      projection?: { contextWindow?: number };
    };
    const reasoningLevel = this.config.reasoningLevel ?? "max";
    this.sessions.set(opts.sessionId, {
      sessionId: opts.sessionId,
      // `session/send` pins the model per turn; use the model the router
      // selected (T3 may have changed it while the session was released).
      modelRef: opts.backendModel,
      reasoningLevel,
      contextWindow: result?.projection?.contextWindow,
    });
    this.absorbCatalog(result?.settings?.model?.available);
  }

  /**
   * zcode's `session/send` carries the model and reasoning level on every turn,
   * so a model switch only has to update the router-side session state.
   */
  async setModel(sessionId: string, backendModel: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) throw new BackendError(`unknown zcode session: ${sessionId}`);
    state.modelRef = backendModel;
  }

  private absorbCatalog(available: ZcodeCatalogEntry[] | undefined): void {
    if (!available?.length || this.catalog) return;
    const filtered = this.config.providers?.length
      ? available.filter((e) => this.config.providers!.includes(e.ref.providerId))
      : available;
    this.catalog = filtered.map((e) => ({
      routerId: modelId("zcode", `${e.ref.providerId}/${e.ref.modelId}`),
      name: e.label,
      backendModel: `${e.ref.providerId}/${e.ref.modelId}`,
      contextWindow: e.contextWindow,
      maxOutputTokens: e.maxOutputTokens,
      reasoningLevels: e.reasoning?.levels?.map((l) => l.value),
      defaultReasoningLevel: e.reasoning?.defaultLevel,
    }));
  }

  async prompt(
    sessionId: string,
    text: string,
    onEvent: BackendEventHandler,
    opts?: { reasoningLevel?: string },
  ): Promise<BackendTurn> {
    await this.ensureStarted();
    const state = this.sessions.get(sessionId);
    if (!state) throw new BackendError(`unknown zcode session: ${sessionId}`);
    if (state.pendingTurn) throw new BackendError("zcode session already has an active turn");

    // Subscribe (idempotent) so turn events stream as session/event notifications.
    await this.rpc!.request("session/subscribe", { sessionId, deliveryKind: "desktop-continuous" });

    state.cancelled = false;
    const [providerId, modelId] = splitRef(state.modelRef);
    const reasoning = opts?.reasoningLevel ?? state.reasoningLevel ?? "max";

    return new Promise<BackendTurn>((resolve, reject) => {
      state.pendingTurn = { resolve, reject, onEvent };
      this.armTurnIdleTimeout(state);
      this.rpc!
        .request("session/send", {
          sessionId,
          content: text,
          modelSelection: { providerId, modelId, options: { reasoningLevel: reasoning } },
        })
        .then((accepted) => {
          if (
            accepted &&
            typeof accepted === "object" &&
            (accepted as { accepted?: boolean }).accepted === false
          ) {
            const pending = state.pendingTurn;
            state.pendingTurn = undefined;
            if (pending) this.clearTurnIdleTimeout(pending);
            reject(new BackendError("zcode rejected session/send", "zcode_send_rejected"));
          }
        })
        .catch((err) => {
          if (state.pendingTurn) {
            const pending = state.pendingTurn;
            state.pendingTurn = undefined;
            this.clearTurnIdleTimeout(pending);
            reject(err instanceof Error ? err : new BackendError(String(err)));
          }
        });
    });
  }

  async cancel(sessionId: string): Promise<void> {
    await this.ensureStarted();
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.cancelled = true;
    try {
      await this.rpc!.request("session/stop", { sessionId });
    } catch {
      // Best effort; the turn may already be finishing.
    }
    if (state.pendingTurn) {
      const pending = state.pendingTurn;
      state.pendingTurn = undefined;
      this.clearTurnIdleTimeout(pending);
      pending.resolve({ stopReason: "cancelled" });
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
    try {
      await this.rpc?.request("session/close", { sessionId });
    } catch {
      // Session may already be closed or the server gone.
    }
  }

  async dispose(): Promise<void> {
    for (const [, state] of this.sessions) {
      const pending = state.pendingTurn;
      if (!pending) continue;
      state.pendingTurn = undefined;
      this.clearTurnIdleTimeout(pending);
      pending.resolve({ stopReason: "cancelled" });
    }
    this.sessions.clear();
    this.proc?.kill();
    this.rpc?.dispose();
    this.rpc = null;
    this.proc = null;
  }
}

function splitRef(ref: string): [string, string] {
  const i = ref.indexOf("/");
  return i >= 0 ? [ref.slice(0, i), ref.slice(i + 1)] : ["", ref];
}

/**
 * Some ZCode installs keep the built-in provider config at
 * `<app>/resources/config/provider/zcode-builtin.json`, while the CLI's
 * candidate list only checks `<cliDir>/provider/…` and
 * `<home>/config/…` — headless spawns then fail to build their provider
 * registry. Mirror the packaged file next to the CLI (additive, refreshed
 * from the app's own copy whenever the app moves or updates it).
 */
function ensureBuiltinProviderConfig(cliPath: string): void {
  try {
    const cliDir = dirname(cliPath);
    const target = join(cliDir, "provider", "zcode-builtin.json");
    if (existsSync(target)) return;
    const source = join(cliDir, "..", "config", "provider", "zcode-builtin.json");
    if (!existsSync(source)) return;
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  } catch {
    // Best effort — a fresh CLI install usually has the file in place already.
  }
}

/** Map a zcode tool.updated payload onto an ACP tool_call_update. */
export function mapToolUpdate(payload: Record<string, unknown>): AcpSessionUpdate {
  const kind = payload.kind as string;
  const base = {
    toolCallId: (payload.toolCallId as string | undefined) ?? "unknown",
    name: (payload.toolName as string | undefined) ?? undefined,
    rawInput: payload.input,
  };
  switch (kind) {
    case "scheduled":
      return { sessionUpdate: "tool_call_update", ...base, status: "pending" };
    case "started":
      return { sessionUpdate: "tool_call_update", ...base, status: "in_progress" };
    case "progress":
      return {
        sessionUpdate: "tool_call_update",
        ...base,
        status: "in_progress",
        rawOutput: payload.outputPreview ?? payload.stdoutTail,
      };
    case "result":
      return { sessionUpdate: "tool_call_update", ...base, status: "completed", rawOutput: payload.result };
    case "error":
      return {
        sessionUpdate: "tool_call_update",
        ...base,
        status: "failed",
        rawOutput: payload.error,
      };
    default:
      return { sessionUpdate: "tool_call_update", ...base, status: "in_progress" };
  }
}
