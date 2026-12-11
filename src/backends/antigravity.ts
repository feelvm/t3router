/**
 * Antigravity backend: proxies ACP to `agy acp`, Google Antigravity's CLI,
 * using the machine's signed-in Gemini account. Models are discovered from a
 * probe session; request/response and permission traffic are relayed to T3 Code
 * like the OpenCode backend.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { AntigravityBackendConfig } from "../config.ts";
import { modelId } from "../modelNames.ts";
import { AcpChildBackend } from "./acpChild.ts";
import type { BackendModel, BackendTurn, BackendEventHandler } from "./types.ts";

type RelayToParent = (method: string, params: Record<string, unknown>) => Promise<unknown>;

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;
const EFFORT_SUFFIX = /^(.*)-(low|medium|high|xhigh)$/;

interface EffortRef {
  base: string;
  level: string;
}

function effortRef(model: string): EffortRef | null {
  const match = EFFORT_SUFFIX.exec(model.trim().toLowerCase());
  return match ? { base: match[1]!, level: match[2]! } : null;
}

function titleCase(model: string): string {
  return model
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** Strip the old effort suffix from a display name, falling back to the id. */
function displayName(base: string, candidates: ReadonlyArray<string>): string {
  for (const candidate of candidates) {
    const cleaned = candidate.replace(/\s*\((?:low|medium|high|xhigh|extra high)\)\s*$/i, "").trim();
    if (cleaned && !effortRef(cleaned) && cleaned.toLowerCase() !== base) return cleaned;
  }
  return titleCase(base);
}

interface EffortGroup {
  names: string[];
  levels: Set<string>;
  contextWindow?: number;
  maxOutputTokens?: number;
}

type Entry = { kind: "plain"; model: BackendModel } | { kind: "group"; base: string; group: EffortGroup };

/**
 * Antigravity advertises one model per effort level (`gemini-4-neon-low`,
 * …). T3 Code has a dedicated reasoning selector, so collapse each family to
 * one entry and let the selector drive the effort-qualified model id.
 */
export function collapseEffortVariants(models: ReadonlyArray<BackendModel>): BackendModel[] {
  const entries: Entry[] = [];
  const indexByBase = new Map<string, number>();
  for (const model of models) {
    const ref = effortRef(model.backendModel);
    // A bare family entry with levels (the imported Neon model) joins the
    // effort-qualified variants of the same family.
    const bareBase =
      !ref && model.backendModel.startsWith("gemini-") && (model.reasoningLevels?.length ?? 0) > 0
        ? model.backendModel.trim().toLowerCase()
        : null;
    if (!ref && bareBase === null) {
      entries.push({ kind: "plain", model });
      continue;
    }
    const base = ref?.base ?? bareBase!;
    let index = indexByBase.get(base);
    if (index === undefined) {
      index = entries.length;
      indexByBase.set(base, index);
      entries.push({ kind: "group", base, group: { names: [], levels: new Set() } });
    }
    const entry = entries[index]!;
    if (entry.kind !== "group") continue;
    entry.group.names.push(model.name);
    if (ref) entry.group.levels.add(ref.level);
    else for (const level of model.reasoningLevels ?? []) entry.group.levels.add(level.toLowerCase());
    if (model.contextWindow !== undefined) {
      entry.group.contextWindow = Math.max(entry.group.contextWindow ?? 0, model.contextWindow);
    }
    if (model.maxOutputTokens !== undefined) {
      entry.group.maxOutputTokens = Math.max(entry.group.maxOutputTokens ?? 0, model.maxOutputTokens);
    }
  }

  return entries.map((entry) => {
    if (entry.kind === "plain") return entry.model;
    const known = EFFORT_LEVELS.filter((level) => entry.group.levels.has(level));
    const extra = [...entry.group.levels].filter(
      (level) => !(EFFORT_LEVELS as ReadonlyArray<string>).includes(level),
    );
    const levels = [...known, ...extra];
    const defaultLevel = levels.includes("high") ? "high" : levels[levels.length - 1];
    return {
      routerId: modelId("antigravity", entry.base),
      name: displayName(entry.base, entry.group.names),
      backendModel: entry.base,
      ...(entry.group.contextWindow === undefined ? {} : { contextWindow: entry.group.contextWindow }),
      ...(entry.group.maxOutputTokens === undefined ? {} : { maxOutputTokens: entry.group.maxOutputTokens }),
      reasoningLevels: levels,
      ...(defaultLevel === undefined ? {} : { defaultReasoningLevel: defaultLevel }),
    };
  });
}

/**
 * Gemini 4 Neon ships in the CLI but is only listed for GEMINI_API_KEY /
 * Application Default Credentials sessions, so Google-account (OAuth) sessions
 * get no Neon entry from `session/new`. Import the family explicitly for now;
 * if the account cannot serve an effort variant, model selection reports it.
 */
const IMPORTED_MODELS: BackendModel[] = [
  {
    routerId: modelId("antigravity", "gemini-4-neon"),
    name: "Gemini 4 Neon",
    backendModel: "gemini-4-neon",
    reasoningLevels: [...EFFORT_LEVELS],
    defaultReasoningLevel: "high",
  },
];

export class AntigravityBackend extends AcpChildBackend {
  /** Router-level base model ⇄ effort-qualified backend model per session. */
  private readonly baseBySession = new Map<string, string>();
  private readonly variantBySession = new Map<string, string>();
  private readonly levelsByBase = new Map<string, ReadonlyArray<string>>();
  private readonly defaultByBase = new Map<string, string>();

  constructor(config: AntigravityBackendConfig, relayToParent: RelayToParent, log?: (line: string) => void) {
    super(
      {
        name: "antigravity",
        command: config.command,
        args: config.args,
        // `agy` installs under LOCALAPPDATA on Windows; probe it before PATH.
        commandCandidates: (exe) => [
          join(process.env["LOCALAPPDATA"] ?? "", "agy", "bin", exe),
          join(homedir(), ".local", "bin", exe),
        ],
        // `session/new` lists effort-qualified ids (e.g. gemini-4-hydrogen-high)
        // under `models.availableModels`; its config option only carries the
        // base family id.
        catalogSource: "available-models",
        // Antigravity switches effort-qualified models through session/set_model.
        modelSelection: "set-model",
        strictModelSelection: true,
        importedModels: IMPORTED_MODELS,
        filterConfigOptionUpdates: true,
      },
      relayToParent,
      log,
    );
  }

  async listModels(): Promise<BackendModel[]> {
    const models = collapseEffortVariants(await super.listModels());
    this.levelsByBase.clear();
    this.defaultByBase.clear();
    for (const model of models) {
      if (!model.reasoningLevels?.length) continue;
      const key = model.backendModel.toLowerCase();
      this.levelsByBase.set(key, model.reasoningLevels);
      if (model.defaultReasoningLevel) this.defaultByBase.set(key, model.defaultReasoningLevel);
    }
    return models;
  }

  /** Base family + backend id to select. Legacy effort-qualified refs are honored. */
  private resolveRequested(backendModel: string): { base: string; variant: string } {
    const ref = effortRef(backendModel);
    if (ref) return { base: ref.base, variant: backendModel.trim() };
    const base = backendModel.trim().toLowerCase();
    return { base, variant: this.variantFor(base) ?? backendModel };
  }

  private variantFor(base: string, level?: string): string | null {
    if (!base.startsWith("gemini-")) return null;
    const levels = this.levelsByBase.get(base) ?? EFFORT_LEVELS;
    const defaultLevel =
      this.defaultByBase.get(base) ?? (levels.includes("high") ? "high" : levels[levels.length - 1]);
    const chosen = level && levels.includes(level) ? level : defaultLevel;
    return chosen === undefined ? null : `${base}-${chosen}`;
  }

  private track(sessionId: string, base: string, variant: string): void {
    this.baseBySession.set(sessionId, base);
    this.variantBySession.set(sessionId, variant);
  }

  async createSession(opts: { cwd: string; backendModel: string }): Promise<string> {
    const { base, variant } = this.resolveRequested(opts.backendModel);
    const sessionId = await super.createSession({ ...opts, backendModel: variant });
    this.track(sessionId, base, variant);
    return sessionId;
  }

  async resumeSession(opts: { sessionId: string; cwd: string; backendModel: string }): Promise<void> {
    const { base, variant } = this.resolveRequested(opts.backendModel);
    await super.resumeSession({ ...opts, backendModel: variant });
    this.track(opts.sessionId, base, variant);
  }

  async setModel(sessionId: string, backendModel: string): Promise<void> {
    const { base, variant } = this.resolveRequested(backendModel);
    await super.setModel(sessionId, variant);
    this.track(sessionId, base, variant);
  }

  async prompt(
    sessionId: string,
    text: string,
    onEvent: BackendEventHandler,
    opts?: { reasoningLevel?: string },
  ): Promise<BackendTurn> {
    const base = this.baseBySession.get(sessionId);
    const level = opts?.reasoningLevel;
    if (base && level) {
      const variant = this.variantFor(base, level);
      if (variant && variant !== this.variantBySession.get(sessionId)) {
        await this.applyModel(sessionId, variant);
        this.track(sessionId, base, variant);
      }
    }
    return super.prompt(sessionId, text, onEvent, opts);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.baseBySession.delete(sessionId);
    this.variantBySession.delete(sessionId);
    await super.closeSession(sessionId);
  }
}
