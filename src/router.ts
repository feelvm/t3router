/**
 * Model Router — an ACP agent that presents one merged model catalog and
 * routes each model to its backend harness.
 *
 * Client-facing (T3 Code): ACP v2 agent over stdio.
 *   session/new        → merged catalog as a "model" config option
 *   session/set_config_option (configId "model") / session/set_model → re-route
 *   session/prompt     → forward to the backend serving the session's model
 *   session/cancel     → forward to the active backend turn
 *   fs/*, terminal/*   → relayed to the parent client for backend sessions
 *
 * No T3 Code changes required: the router registers as an ACP Registry
 * "Local command" provider instance.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { NdjsonRpc } from "./jsonrpc.ts";
import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpInitializeResponse,
  AcpSessionUpdate,
} from "./acp/types.ts";
import { matchesModelPattern, resolveModelRouting, type RoutingBackendCatalog, type RoutingSettings } from "./routing.ts";
import { loadConfig, type RouterConfig } from "./config.ts";
import type { Backend, BackendModel } from "./backends/types.ts";
import { ZcodeBackend } from "./backends/zcode.ts";
import { OpencodeBackend } from "./backends/opencode.ts";
import { AntigravityBackend } from "./backends/antigravity.ts";
import { isCacheFresh, loadCatalogCache, saveCatalogCache } from "./catalogCache.ts";
import { modelId, prettyModelName } from "./modelNames.ts";
import {
  listPersistedSessions,
  loadPersistedSession,
  prunePersistedSessions,
  savePersistedSession,
} from "./sessionStore.ts";

interface BackendSessionRef {
  /** Native backend session id. */
  sessionId: string;
  /** Model the backend session was created/last switched to. */
  backendModel: string;
  /** Restored from disk; the native session must be reattached before use. */
  needsResume?: boolean;
}

interface RouterSession {
  id: string;
  cwd: string;
  /** Router-level model id currently selected. */
  modelId: string;
  /** Reasoning effort for zcode-routed models (from the thought_level option). */
  thoughtLevel?: string;
  /** backend name → backend session (created lazily per backend). */
  backendSessions: Map<string, BackendSessionRef>;
  /** In-flight backend session setup, shared by concurrent requests. */
  pendingBackendSessions: Map<string, Promise<string>>;
}

export class ModelRouter {
  private readonly config: RouterConfig;
  private readonly backends = new Map<string, Backend>();
  private readonly sessions = new Map<string, RouterSession>();
  private catalog: RoutingBackendCatalog[] = [];
  private catalogPromise: Promise<RoutingBackendCatalog[]> | null = null;
  /** router session id → backend with an active turn (for cancel). */
  private activeTurns = new Map<string, { backend: string; backendSessionId: string }>();
  private readonly routingSettings: RoutingSettings;

  constructor(
    private readonly rpc: NdjsonRpc,
    configPath: string | undefined,
    private readonly log: (line: string) => void = () => {},
  ) {
    this.config = loadConfig(configPath ?? process.env["MODEL_ROUTER_CONFIG"] ?? join(homedir(), ".model-router", "router.json"));
    this.routingSettings = {
      enabled: true,
      rules: this.config.rules ?? [],
      harnessPriority: this.config.harnessPriority ?? [],
    };
    this.setupBackends();
    prunePersistedSessions();
    // Warm backends early so the first session/new is fast.
    void this.buildCatalog().catch((err) => this.log(`[router] catalog warmup failed: ${String(err)}`));
  }

  private setupBackends() {
    const dataDir = join(homedir(), ".model-router");
    const zc = this.config.backends?.zcode;
    if (zc?.enabled !== false) {
      this.backends.set(
        "zcode",
        new ZcodeBackend(zc ?? {}, join(dataDir, "zcode-workspace"), this.log),
      );
    }
    const oc = this.config.backends?.opencode;
    if (oc?.enabled !== false) {
      this.backends.set(
        "opencode",
        new OpencodeBackend(
          oc ?? {},
          async (method, params) => this.relayBackendRequest(method, params),
          this.log,
        ),
      );
    }
    const ag = this.config.backends?.antigravity;
    if (ag?.enabled !== false) {
      this.backends.set(
        "antigravity",
        new AntigravityBackend(
          ag ?? {},
          async (method, params) => this.relayBackendRequest(method, params),
          this.log,
        ),
      );
    }
  }

  /** Backend→parent (T3 Code) request relay: rewrite the session id, await result. */
  private async relayBackendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const backendSessionId = params["sessionId"];
    let routerSessionId = backendSessionId;
    if (typeof backendSessionId === "string") {
      const session = [...this.sessions.values()].find((s) =>
        [...s.backendSessions.values()].some((ref) => ref.sessionId === backendSessionId),
      );
      if (session) routerSessionId = session.id;
    }
    const result = await this.rpc.request(method, { ...params, sessionId: routerSessionId }, 10 * 60_000);
    return result ?? {};
  }

  async buildCatalog(): Promise<RoutingBackendCatalog[]> {
    // Await an in-flight build instead of returning a provisional cache snapshot:
    // a backend enabled since the cache was written would otherwise stay hidden.
    if (this.catalogPromise) return this.catalogPromise;
    if (this.catalog.length > 0) return this.catalog;
    this.catalogPromise = this.buildCatalogInner();
    return this.catalogPromise;
  }

  private async buildCatalogInner(): Promise<RoutingBackendCatalog[]> {
    // Cache-first: T3 Code spawns the router per probe; a fresh spawn must
    // answer session/new immediately. Stale caches are served now and
    // refreshed in the background.
    const cached = loadCatalogCache();
    if (cached && cached.backends.length > 0) {
      this.catalog = this.catalogFromBackendModels(cached.backends);
      const cachedNames = new Set(cached.backends.map((b) => b.backend));
      const missing = [...this.backends.keys()].filter((name) => !cachedNames.has(name));
      if (missing.length > 0) {
        // A backend enabled since the cache was written (e.g. antigravity after
        // an upgrade): fetch just those, so their models appear immediately
        // instead of after the 6h TTL.
        try {
          await this.fetchAndStoreCatalog(new Set(missing));
        } catch (err) {
          this.log(`[router] catalog fetch for ${missing.join(",")} failed: ${String(err)}`);
        }
        return this.catalog;
      }
      if (isCacheFresh(cached)) return this.catalog;
      void this.refreshCatalogInBackground(cached);
      return this.catalog;
    }
    await this.fetchAndStoreCatalog();
    return this.catalog;
  }

  private catalogFromBackendModels(
    backends: ReadonlyArray<{ backend: string; models: BackendModel[] }>,
  ): RoutingBackendCatalog[] {
    const entries: RoutingBackendCatalog[] = [];
    for (const { backend, models } of backends) {
      // Backend-level provider filters (e.g. zcode restricted to opencode-go-chat)
      // must also apply to cached entries, not just live fetches.
      const providersFilter =
        backend === "zcode" ? this.config.backends?.zcode?.providers : undefined;
      const effective = providersFilter?.length
        ? models.filter((m) => providersFilter.includes(m.backendModel.split("/")[0] ?? ""))
        : models;
      entries.push({
        backend,
        models: effective.map((m) => ({
          // Ids are `provider/leaf` from the backend ref, never the
          // (provider-prefixed) display name: `opencodego/glm-5.4`, not
          // `opencode go / glm-5.4`. Old caches with name-shaped ids normalize
          // here too.
          id: m.backendModel ? modelId(backend, m.backendModel) : m.routerId,
          name: m.name,
          backend,
          backendModel: m.backendModel,
          aliases: m.aliases,
          contextWindow: m.contextWindow,
          reasoningLevels: m.reasoningLevels,
          defaultReasoningLevel: m.defaultReasoningLevel,
        })),
      });
    }
    for (const m of this.config.staticModels ?? []) {
      let cat = entries.find((c) => c.backend === m.backend);
      if (!cat) {
        cat = { backend: m.backend, models: [] };
        entries.push(cat);
      }
      if (!cat.models.some((x) => x.id === m.id.toLowerCase())) {
        cat.models.push({ id: m.id.toLowerCase(), name: m.name ?? m.id, backend: m.backend, backendModel: m.backendModel });
      }
    }
    return entries;
  }

  private async fetchAndStoreCatalog(onlyBackends?: ReadonlySet<string>): Promise<void> {
    // A backend that fails transiently (e.g. spawn races) must not erase its
    // last-known entries: merge failures with the previous cache instead of
    // overwriting.
    const cached = loadCatalogCache();
    const previous = new Map(cached?.backends.map((b) => [b.backend, b.models]));
    const stored: Array<{ backend: string; models: BackendModel[] }> = [];
    for (const [name, backend] of this.backends) {
      if (onlyBackends && !onlyBackends.has(name)) {
        const cachedModels = previous.get(name);
        if (cachedModels?.length) stored.push({ backend: name, models: cachedModels });
        continue;
      }
      try {
        const models = await backend.listModels();
        stored.push({ backend: name, models });
      } catch (err) {
        this.log(`[router] backend ${name} catalog failed: ${String(err)}`);
        const lastKnown = previous.get(name);
        if (lastKnown?.length) stored.push({ backend: name, models: lastKnown });
      }
    }
    this.catalog = this.catalogFromBackendModels(stored);
    if (stored.length > 0) saveCatalogCache(stored);
  }

  private async refreshCatalogInBackground(previous: { savedAtMs: number }): Promise<void> {
    try {
      await this.fetchAndStoreCatalog();
      // Live sessions created from the stale cache get the fresh option set.
      const models = await this.advertisedModels();
      const modelId = ModelRouter.findModel(models, this.config.defaultModel)?.id ?? models[0]?.id;
      if (modelId) {
        for (const session of this.sessions.values()) {
          this.emitUpdate(session.id, {
            sessionUpdate: "config_option_update",
            configOptions: [
              this.modelConfigOption(ModelRouter.findModel(models, session.modelId)?.id ?? session.modelId, models),
            ],
          });
        }
      }
    } catch (err) {
      this.log(`[router] catalog background refresh failed: ${String(err)}`);
    }
    void previous;
  }

  /**
   * Advertised catalog: every model appears under the backend that routing
   * actually decides on, so picker grouping, per-model capabilities (reasoning
   * levels) and real request routing never disagree. An id whose rule points at
   * another backend is dropped here (that backend advertises its own id);
   * models no backend can serve per the rules stay hidden rather than lying.
   */
  async advertisedModels(): Promise<Array<{ id: string; name: string; backend: string; backendModel: string; contextWindow?: number; reasoningLevels?: ReadonlyArray<string>; defaultReasoningLevel?: string }>> {
    const cats = await this.buildCatalog();
    const priority = this.config.harnessPriority ?? [];
    const rank = (b: string) => {
      const i = priority.indexOf(b);
      return i >= 0 ? i : priority.length;
    };
    const only = this.config.onlyBackend;
    const onlyModels = this.config.onlyModels;
    const hidden = this.config.hiddenModels ?? [];
    const isHidden = (m: { id: string; backendModel: string }) =>
      hidden.some((h) => matchesModelPattern(m.id, h) || matchesModelPattern(m.backendModel, h));
    const isAllowed = (m: { id: string; backendModel: string }) =>
      !onlyModels || onlyModels.some((p) => matchesModelPattern(m.id, p) || matchesModelPattern(m.backendModel, p));
    type Advertised = { id: string; name: string; backend: string; backendModel: string; contextWindow?: number; reasoningLevels?: ReadonlyArray<string>; defaultReasoningLevel?: string };
    type Candidate = { model: (typeof cats)[number]["models"][number]; backend: string };
    const candidates: Candidate[] = [];
    for (const cat of [...cats].sort((a, b) => rank(a.backend) - rank(b.backend))) {
      if (only && cat.backend !== only) continue;
      for (const m of cat.models) {
        if (!isHidden(m) && isAllowed(m)) candidates.push({ model: m, backend: cat.backend });
      }
    }
    const byId = new Map<string, Advertised>();
    const decisionById = new Map<string, ReturnType<typeof resolveModelRouting>>();
    const decisionFor = (id: string) => {
      if (!decisionById.has(id)) {
        decisionById.set(id, resolveModelRouting(id, this.routingSettings, cats));
      }
      return decisionById.get(id) ?? null;
    };
    for (const { model: m, backend } of candidates) {
      if (byId.has(m.id)) continue;
      const decision = decisionFor(m.id);
      // A rule pointing this id at a different backend: that backend advertises
      // its own (possibly differently-spelled) id instead.
      if (decision && decision.backend !== backend) continue;
      byId.set(m.id, {
        id: m.id,
        name: prettyModelName(backend, m.name, m.backendModel),
        backend,
        backendModel: m.backendModel,
        contextWindow: m.contextWindow,
        reasoningLevels: m.reasoningLevels,
        defaultReasoningLevel: m.defaultReasoningLevel,
      });
    }
    return [...byId.values()];
  }

  private static findModel<T extends { id: string; name: string; backendModel: string }>(
    models: ReadonlyArray<T>,
    wanted: string | undefined,
  ): T | undefined {
    const value = wanted?.trim().toLowerCase();
    if (!value) return undefined;
    return (
      models.find((m) => m.id === value) ??
      models.find((m) => m.id.slice(m.id.lastIndexOf("/") + 1) === value) ??
      models.find((m) => m.backendModel.toLowerCase() === value) ??
      models.find((m) => m.name.toLowerCase() === value)
    );
  }

  /**
   * Older Antigravity threads selected an effort-qualified id
   * (`gemini-4-neon-low`) before levels were collapsed. Map it back to the
   * family model + level so the thread keeps its effort.
   */
  private static effortSelection<T extends { reasoningLevels?: ReadonlyArray<string> }>(
    models: ReadonlyArray<T & { id: string; name: string; backendModel: string }>,
    wanted: string | undefined,
  ): { model: T & { id: string; name: string; backendModel: string }; level: string } | undefined {
    const value = wanted?.trim().toLowerCase();
    const match = value ? /^(.*)-(low|medium|high|xhigh)$/.exec(value) : null;
    if (!match) return undefined;
    const model = ModelRouter.findModel(models, match[1]);
    return model?.reasoningLevels?.includes(match[2]!) ? { model, level: match[2]! } : undefined;
  }

  private static backendLabel(backend: string): string {
    if (backend === "zcode") return "ZCode";
    if (backend === "opencode") return "OpenCode";
    return backend.charAt(0).toUpperCase() + backend.slice(1);
  }

  private static subProviderLabel(backendModel: string): string | null {
    const providerId = backendModel.split("/")[0] ?? "";
    switch (providerId) {
      case "opencode-go-chat":
      case "opencode-go":
        return "OpenCode Go";
      case "zai-api":
        return "Z.ai API";
      case "opencode":
        return "OpenCode Free";
      default:
        return null;
    }
  }

  private static modelDescription(m: { backend: string; backendModel: string; contextWindow?: number }): string {
    const parts = [`via ${ModelRouter.backendLabel(m.backend)}`];
    const sub = ModelRouter.subProviderLabel(m.backendModel);
    if (sub) parts.push(sub);
    if (m.contextWindow && m.contextWindow >= 1000) {
      parts.push(`${Math.round(m.contextWindow / 1000)}k context`);
    }
    return parts.join(" · ");
  }

  /** Grouped by backend so the picker shows which harness serves each model. */
  private modelConfigOption(currentValue: string, models: Awaited<ReturnType<ModelRouter["advertisedModels"]>>): AcpConfigOption {
    const priority = this.config.harnessPriority ?? [];
    const rank = (b: string) => {
      const i = priority.indexOf(b);
      return i >= 0 ? i : priority.length;
    };
    const backends = [...new Set(models.map((m) => m.backend))].sort((a, b) => rank(a) - rank(b));
    const groups = backends.map((backend, i) => ({
      groupId: `backend-${i}`,
      name: ModelRouter.backendLabel(backend),
      options: models
        .filter((m) => m.backend === backend)
        .map((m) => ({
          value: m.id,
          name: m.name,
          description: ModelRouter.modelDescription(m),
        })),
    }));
    return {
      configId: "model",
      name: "Model",
      description: "Routed model — the router picks the harness that serves it.",
      category: "model",
      type: "select",
      currentValue,
      options: groups,
    };
  }

  private static reasoningLabel(level: string): string {
    const labels: Record<string, string> = {
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "XHigh",
      max: "Max",
      minimal: "Minimal",
      disabled: "Disabled",
      enabled: "Enabled",
    };
    return labels[level.toLowerCase()] ?? level;
  }

  /**
   * Effort values that are not real choices: "none" disables reasoning and
   * "default" just defers to the provider. The dropdown offers concrete levels
   * and defaults to the strongest one instead.
   */
  private static readonly HIDDEN_REASONING_LEVELS = new Set(["none", "default"]);

  private static visibleReasoningLevels(model: { reasoningLevels?: ReadonlyArray<string> } | undefined): string[] {
    return (model?.reasoningLevels ?? []).filter(
      (level) => !ModelRouter.HIDDEN_REASONING_LEVELS.has(level.toLowerCase()),
    );
  }

  /** Strongest advertised level (`max`, else the last listed) unless the model names one. */
  private static strongestReasoningLevel(
    model: { defaultReasoningLevel?: string } | undefined,
    levels: ReadonlyArray<string>,
  ): string | undefined {
    const configured = model?.defaultReasoningLevel;
    const configuredLevel = configured
      ? levels.find((level) => level.toLowerCase() === configured.toLowerCase())
      : undefined;
    if (configuredLevel) return configuredLevel;
    return levels.find((level) => level.toLowerCase() === "max") ?? levels[levels.length - 1];
  }

  /** The level a prompt should run at: the session's choice, else the model default. */
  private static effectiveReasoningLevel(
    model: { reasoningLevels?: ReadonlyArray<string>; defaultReasoningLevel?: string } | undefined,
    wanted: string | undefined,
  ): string | undefined {
    const levels = ModelRouter.visibleReasoningLevels(model);
    if (levels.length === 0) return undefined;
    const chosen = wanted
      ? levels.find((level) => level.toLowerCase() === wanted.toLowerCase())
      : undefined;
    return chosen ?? ModelRouter.strongestReasoningLevel(model, levels);
  }

  /**
   * Reasoning-effort selector. Only offered for models that expose levels
   * (zcode/zai, Antigravity Gemini and OpenCode effort levels).
   * `thought_level` is what T3 Code maps to its reasoning dropdown; the probe
   * opens each model once, so the per-model option descriptors are learned for
   * every model that has one.
   */
  private thoughtLevelOption(currentModel: { id: string; backend: string; reasoningLevels?: ReadonlyArray<string>; defaultReasoningLevel?: string } | undefined, currentValue?: string): AcpConfigOption | null {
    const levels = ModelRouter.visibleReasoningLevels(currentModel);
    if (levels.length === 0) return null;
    const selected = currentValue
      ? levels.find((level) => level.toLowerCase() === currentValue.toLowerCase())
      : undefined;
    return {
      configId: "thought_level",
      name: "Reasoning",
      description: "Reasoning effort for this model.",
      category: "thought_level",
      type: "select",
      currentValue: selected ?? ModelRouter.strongestReasoningLevel(currentModel, levels)!,
      options: levels.map((l) => ({ value: l, name: ModelRouter.reasoningLabel(l) })),
    };
  }

  private async findAdvertisedModel(id: string) {
    const models = await this.advertisedModels();
    return ModelRouter.findModel(models, id);
  }

  /** Full option set for a session: the grouped model list plus the reasoning selector (when the current model supports it). */
  private async sessionConfigOptions(session: RouterSession): Promise<AcpConfigOption[]> {
    const models = await this.advertisedModels();
    const current = ModelRouter.findModel(models, session.modelId) ?? models[0];
    // A persisted or custom id can be a bare leaf/name; show the canonical id
    // the picker knows while routing keeps accepting the original.
    const currentId = current?.id ?? session.modelId;
    const options = [this.modelConfigOption(currentId, models)];
    const thought = this.thoughtLevelOption(current, session.thoughtLevel);
    if (thought) options.push(thought);
    return options;
  }

  /** Resolve the session's model to a backend + backend model ref. */
  private async resolveBackend(session: RouterSession): Promise<{ backend: Backend; backendModel: string; routerModelId: string }> {
    const cats = await this.buildCatalog();
    const decision = resolveModelRouting(session.modelId, this.routingSettings, cats);
    if (decision) {
      const backend = this.backends.get(decision.backend);
      if (!backend) throw new Error(`routing decided on unavailable backend ${decision.backend}`);
      return { backend, backendModel: decision.backendModel, routerModelId: decision.id };
    }
    // No rule/catalog match: fall back to an exact advertised entry.
    const models = await this.advertisedModels();
    const exact = models.find((m) => m.id === session.modelId.toLowerCase());
    if (exact) {
      const backend = this.backends.get(exact.backend);
      if (!backend) throw new Error(`model ${exact.id} backend unavailable`);
      return { backend, backendModel: exact.backendModel, routerModelId: exact.id };
    }
    throw new Error(`no backend offers model "${session.modelId}"`);
  }

  /** Mirror in-memory session state to disk so a respawned router can resume it. */
  private persistSession(session: RouterSession): void {
    try {
      savePersistedSession({
        id: session.id,
        cwd: session.cwd,
        modelId: session.modelId,
        ...(session.thoughtLevel === undefined ? {} : { thoughtLevel: session.thoughtLevel }),
        backendSessions: Object.fromEntries(
          [...session.backendSessions].map(([backend, ref]) => [
            backend,
            { sessionId: ref.sessionId, backendModel: ref.backendModel },
          ]),
        ),
        updatedAtMs: Date.now(),
      });
    } catch (err) {
      this.log(`[router] session ${session.id} persist failed: ${String(err)}`);
    }
  }

  private async ensureBackendSession(session: RouterSession, backendName: string, backendModel: string): Promise<string> {
    const pending = session.pendingBackendSessions.get(backendName);
    if (pending) return pending;

    const setup = this.prepareBackendSession(session, backendName, backendModel);
    session.pendingBackendSessions.set(backendName, setup);
    try {
      return await setup;
    } finally {
      session.pendingBackendSessions.delete(backendName);
    }
  }

  private async prepareBackendSession(session: RouterSession, backendName: string, backendModel: string): Promise<string> {
    const backend = this.backends.get(backendName)!;
    const existing = session.backendSessions.get(backendName);
    if (existing) {
      let reusable: BackendSessionRef | undefined = existing;
      if (existing.needsResume) {
        try {
          if (!backend.resumeSession) throw new Error(`${backendName} backend does not support resume`);
          await backend.resumeSession({
            sessionId: existing.sessionId,
            cwd: session.cwd,
            backendModel,
          });
          existing.needsResume = false;
          this.log(`[router] session ${session.id} resumed ${backendName} session ${existing.sessionId}`);
        } catch (err) {
          this.log(
            `[router] session ${session.id} could not resume ${backendName} session ${existing.sessionId}, creating a fresh one: ${String(err)}`,
          );
          session.backendSessions.delete(backendName);
          this.persistSession(session);
          reusable = undefined;
        }
      }
      if (reusable) {
        if (reusable.backendModel !== backendModel) {
          try {
            if (backend.setModel) {
              await backend.setModel(reusable.sessionId, backendModel);
            } else {
              throw new Error(`${backendName} backend cannot switch models in place`);
            }
            reusable.backendModel = backendModel;
            this.persistSession(session);
          } catch (err) {
            this.log(
              `[router] session ${session.id} could not switch ${backendName} session ${reusable.sessionId} to ${backendModel}, creating a fresh one: ${String(err)}`,
            );
            session.backendSessions.delete(backendName);
            this.persistSession(session);
            reusable = undefined;
          }
        }
      }
      if (reusable) return reusable.sessionId;
    }
    const id = await backend.createSession({ cwd: session.cwd, backendModel });
    session.backendSessions.set(backendName, { sessionId: id, backendModel });
    this.persistSession(session);
    return id;
  }

  private flattenPrompt(blocks: AcpContentBlock[]): string {
    const parts: string[] = [];
    for (const b of blocks) {
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      else if (b.type === "resource_link") parts.push(`[context: ${b.uri}]`);
      else if (b.type === "image") parts.push("[image attached — not forwarded by model-router v1]");
      else if (b.type === "resource") parts.push("[resource attached — not forwarded by model-router v1]");
    }
    return parts.join("\n").trim();
  }

  private emitUpdate(sessionId: string, update: AcpSessionUpdate) {
    this.rpc.notify("session/update", { sessionId, update });
  }

  /**
   * ACP v2 completion signal. T3 Code's client keeps `session/prompt` pending
   * until it receives an `idle` state_update for the session — the prompt
   * response's stopReason alone does not settle the turn. Emit this before
   * returning the response, otherwise the thread stays "working" forever after
   * the model has finished streaming.
   */
  private emitTurnIdle(sessionId: string, stopReason: string) {
    this.emitUpdate(sessionId, { sessionUpdate: "state_update", state: "idle", stopReason });
  }

  // ---- ACP agent method handlers ----

  async handleInitialize(): Promise<AcpInitializeResponse> {
    // `capabilities.session` enables the ACP v2 session methods, including
    // `session/resume` when T3 Code reopens a released provider session.
    return {
      protocolVersion: 2,
      info: { name: "model-router", version: "0.1.0" },
      capabilities: { session: {} },
      authMethods: [],
    };
  }

  /**
   * Models for a new session, bounded: the client's probe expects a fast
   * session/new. If the catalog is still building (no cache yet), respond with
   * a placeholder and push `config_option_update` once the real catalog lands.
   */
  private sessionCatalog(): Promise<Awaited<ReturnType<ModelRouter["advertisedModels"]>>> {
    const timeout = new Promise<Awaited<ReturnType<ModelRouter["advertisedModels"]>>>(
      (resolve) => setTimeout(() => resolve([]), 5_000),
    );
    return Promise.race([this.advertisedModels(), timeout]);
  }

  async handleSessionNew(params: { cwd?: string }): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }> {
    const cwd = params.cwd ?? process.cwd();
    const models = await this.sessionCatalog();
    const configuredDefault = this.config.defaultModel?.toLowerCase();
    const modelId =
      ModelRouter.findModel(models, configuredDefault)?.id ?? models[0]?.id ?? configuredDefault ?? "default";
    const id = `r-${randomUUID()}`;
    const session: RouterSession = {
      id,
      cwd,
      modelId,
      backendSessions: new Map(),
      pendingBackendSessions: new Map(),
    };
    this.sessions.set(id, session);
    this.persistSession(session);
    const configOptions = await this.sessionConfigOptions(session);
    this.log(`[router] session ${id} created (cwd ${cwd}), model ${session.modelId} (${models.length} advertised)`);
    return { sessionId: id, configOptions };
  }

  /**
   * Reattach the session T3 Code is resuming after releasing/killing the
   * router process. Backend native session ids come from disk and are lazily
   * reattached on the next prompt (so an unreachable backend does not block the
   * resume response). Unknown ids still produce a usable, empty session.
   */
  async handleSessionResume(params: { sessionId?: string; cwd?: string }): Promise<{ configOptions: AcpConfigOption[] }> {
    const id = typeof params.sessionId === "string" ? params.sessionId : "";
    if (!id) throw new Error("session/resume requires a sessionId");

    let session = this.sessions.get(id);
    if (session) {
      this.log(`[router] session ${id} resumed (in process)`);
      return { configOptions: await this.sessionConfigOptions(session) };
    }

    const persisted = loadPersistedSession(id);
    const cwd = params.cwd ?? persisted?.cwd ?? process.cwd();
    const models = await this.sessionCatalog();
    const configuredDefault = this.config.defaultModel?.toLowerCase();
    const fallbackModel =
      ModelRouter.findModel(models, configuredDefault)?.id ?? models[0]?.id ?? configuredDefault ?? "default";
    const backendSessions = new Map<string, BackendSessionRef>();
    for (const [backend, ref] of Object.entries(persisted?.backendSessions ?? {})) {
      if (!ref || typeof ref.sessionId !== "string") continue;
      backendSessions.set(backend, {
        sessionId: ref.sessionId,
        backendModel: typeof ref.backendModel === "string" ? ref.backendModel : "",
        needsResume: true,
      });
    }
    const persistedEffort = ModelRouter.effortSelection(models, persisted?.modelId);
    session = {
      id,
      cwd,
      modelId:
        ModelRouter.findModel(models, persisted?.modelId)?.id ??
        persistedEffort?.model.id ??
        persisted?.modelId ??
        fallbackModel,
      thoughtLevel: persisted?.thoughtLevel ?? persistedEffort?.level,
      backendSessions,
      pendingBackendSessions: new Map(),
    };
    this.sessions.set(id, session);
    this.persistSession(session);
    this.log(
      `[router] session ${id} resumed (persisted ${persisted ? "yes" : "no"}, cwd ${cwd}, backends ${[
        ...backendSessions.keys(),
      ].join(",") || "none"})`,
    );
    return { configOptions: await this.sessionConfigOptions(session) };
  }

  handleSessionList(params: { cwd?: string | null }) {
    const sessions = listPersistedSessions()
      .filter((session) => params.cwd == null || session.cwd === params.cwd)
      .map((session) => ({ sessionId: session.id, cwd: session.cwd }));
    return { sessions };
  }

  async handleSessionClose(params: { sessionId?: string }): Promise<void> {
    const session = params.sessionId ? this.sessions.get(params.sessionId) : undefined;
    if (!session) return;

    const cancellation = this.handleCancel(params);
    this.sessions.delete(session.id);
    await cancellation;
    await Promise.allSettled(session.pendingBackendSessions.values());
    for (const [name, ref] of session.backendSessions) {
      if (!ref.needsResume) await this.backends.get(name)?.closeSession?.(ref.sessionId);
    }
  }

  async handleSetConfigOption(params: { sessionId?: string; configId?: string; value?: unknown }): Promise<{ configOptions: AcpConfigOption[] }> {
    const session = params.sessionId ? this.sessions.get(params.sessionId) : undefined;
    if (!session) throw new Error(`unknown session ${String(params.sessionId)}`);
    const models = await this.sessionCatalog();

    if (params.configId === "thought_level") {
      const current = ModelRouter.findModel(models, session.modelId);
      const allowed = ModelRouter.visibleReasoningLevels(current);
      const next = String(params.value ?? "").toLowerCase();
      if (allowed.length > 0 && !allowed.some((level) => level.toLowerCase() === next)) {
        throw new Error(`unknown reasoning level "${next}" for ${session.modelId}`);
      }
      session.thoughtLevel = next;
      this.persistSession(session);
      this.log(`[router] session ${session.id} thought level → ${next}`);
      const configOptions = await this.sessionConfigOptions(session);
      this.emitUpdate(session.id, { sessionUpdate: "config_option_update", configOptions });
      return { configOptions };
    }

    if (params.configId !== "model") return { configOptions: [] };
    const next = String(params.value ?? "").trim().toLowerCase();
    if (!next) throw new Error("empty model id");
    // Unknown ids are accepted (e.g. T3 Code custom models); routing resolves
    // them at prompt time — rules first, then catalog, then backend pass-through.
    // Old leaf/name-shaped ids stay usable because routing matches suffixes and
    // the config option shows the canonical provider/leaf id when it knows one.
    const effort = ModelRouter.effortSelection(models, next);
    session.modelId = ModelRouter.findModel(models, next)?.id ?? effort?.model.id ?? next;
    // A model switch resets the reasoning level to the new model's default,
    // except an old effort-qualified id, which carries its level.
    session.thoughtLevel = effort?.level;
    this.persistSession(session);
    const configOptions = await this.sessionConfigOptions(session);
    if (models.length > 0) {
      this.emitUpdate(session.id, { sessionUpdate: "config_option_update", configOptions });
    }
    this.log(`[router] session ${session.id} model → ${next}`);
    // ACP requires the full option set in the response.
    return { configOptions };
  }

  async handleSessionPrompt(params: { sessionId?: string; prompt?: AcpContentBlock[] }): Promise<{ stopReason: string }> {
    const session = params.sessionId ? this.sessions.get(params.sessionId) : undefined;
    if (!session) throw new Error(`unknown session ${String(params.sessionId)}`);
    const text = this.flattenPrompt(params.prompt ?? []);
    if (!text) {
      this.emitTurnIdle(session.id, "end_turn");
      return { stopReason: "end_turn" };
    }

    const { backend, backendModel } = await this.resolveBackend(session);
    if (this.sessions.get(session.id) !== session) return { stopReason: "cancelled" };
    const backendSessionId = await this.ensureBackendSession(session, backend.name, backendModel);
    if (this.sessions.get(session.id) !== session) return { stopReason: "cancelled" };
    const active = { backend: backend.name, backendSessionId };
    this.activeTurns.set(session.id, active);
    // No selection (or a legacy "default"/"none") runs at the model's strongest
    // advertised effort, which is "max" wherever the provider supports it.
    const model = await this.findAdvertisedModel(session.modelId);
    const reasoningLevel = ModelRouter.effectiveReasoningLevel(model, session.thoughtLevel);
    try {
      const turn = await backend.prompt(
        backendSessionId,
        text,
        (update) => this.emitUpdate(session.id, update),
        { reasoningLevel },
      );
      this.emitTurnIdle(session.id, turn.stopReason);
      return { stopReason: turn.stopReason };
    } catch (err) {
      this.log(
        `[router] session ${session.id} ${backend.name} turn failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw err;
    } finally {
      if (this.activeTurns.get(session.id) === active) this.activeTurns.delete(session.id);
    }
  }

  async handleCancel(params: { sessionId?: string }): Promise<void> {
    const session = params.sessionId ? this.sessions.get(params.sessionId) : undefined;
    if (!session) return;
    const active = this.activeTurns.get(session.id);
    if (!active) return;
    const backend = this.backends.get(active.backend);
    await backend?.cancel(active.backendSessionId);
  }

  async dispose(): Promise<void> {
    for (const [, backend] of this.backends) {
      await backend.dispose().catch(() => {});
    }
  }
}
