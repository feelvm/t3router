/**
 * Model routing resolution: maps a requested model id to a backend + backend model.
 *
 * Order of precedence:
 *  1. Explicit rules (exact match, then suffix-after-"/", then trailing-`*` wildcard
 *     prefix match) against the requested id, its aliases, and display name.
 *  2. Auto-match across backend catalogs in `harnessPriority` order: exact id,
 *     then suffix match (e.g. "glm-5.3-flash" matches
 *     "opencodego/glm-5.3-flash"), then display name.
 * First backend that offers the model wins within each tier.
 */

export interface RoutingRule {
  /** Requested model id or pattern. Case-insensitive. Trailing `*` = prefix wildcard. */
  match: string;
  /** Backend name (e.g. "zcode", "opencode"). */
  backend: string;
  /** Optional exact backend model ref override (e.g. "zai-api/GLM-5.3-Flash"). */
  model?: string;
}

export interface RoutingSettings {
  enabled: boolean;
  rules: RoutingRule[];
  /** Backend names in priority order; absent = config order. */
  harnessPriority: string[];
}

export interface RoutingModelEntry {
  /** Router-level id as advertised to the client. */
  id: string;
  name: string;
  /** Backend that serves this model. */
  backend: string;
  /** Backend-native model reference (e.g. "zai-api/GLM-5.3-Flash"). */
  backendModel: string;
  aliases?: string[];
  contextWindow?: number;
  reasoningLevels?: ReadonlyArray<string>;
  defaultReasoningLevel?: string;
}

export type MatchedBy = "rule-exact" | "rule-suffix" | "rule-wildcard" | "slug" | "suffix" | "name";

export interface RoutingDecision {
  id: string;
  backend: string;
  backendModel: string;
  matchedBy: MatchedBy;
}

const norm = (s: string) => s.trim().toLowerCase();

function suffixOf(id: string): string {
  const i = id.lastIndexOf("/");
  return i >= 0 ? id.slice(i + 1).trim() : id;
}

/**
 * Case-insensitive pattern match used by allowlists and blocklists: exact id,
 * id suffix after "/", trailing-`*` prefix (`glm*`), leading-`*` suffix
 * (`*free`), or `*substring*` contains (`*deepseek*`).
 */
export function matchesModelPattern(value: string, pattern: string): boolean {
  const v = norm(value);
  const p = norm(pattern);
  if (!p) return false;
  // Advertised ids are `provider/leaf`; users still write `glm*` or
  // `gemini-4-neon`. Match either the full id or its leaf.
  const candidates = v.includes("/") ? [v, suffixOf(v)] : [v];
  return candidates.some((candidate) => {
    if (p === candidate) return true;
    if (p.startsWith("*") && p.endsWith("*") && p.length > 2) {
      return candidate.includes(p.slice(1, -1));
    }
    if (p.startsWith("*") && p.length > 1) {
      return candidate.endsWith(p.slice(1));
    }
    return p.endsWith("*") && candidate.startsWith(p.slice(0, -1));
  });
}

/** Match `requested` against a rule pattern: exact, suffix, or trailing-* wildcard. */
function ruleTier(requested: string, pattern: string): "exact" | "suffix" | "wildcard" | null {
  const p = norm(pattern);
  const r = norm(requested);
  if (p === r) return "exact";
  const leaf = suffixOf(r);
  if (p === leaf) return "suffix";
  if (p.endsWith("*")) {
    const prefix = p.slice(0, -1);
    // Rules keep matching after ids gain a provider namespace: `glm*` still
    // hits both `glm-5.3-flash` and `opencodego/glm-5.3-flash`.
    if (r.startsWith(prefix) || leaf.startsWith(prefix)) return "wildcard";
  }
  return null;
}

const TIER_ORDER: Record<Exclude<MatchedBy, never> | "rule-exact" | "rule-suffix" | "rule-wildcard", number> = {
  "rule-exact": 0,
  "rule-suffix": 1,
  "rule-wildcard": 2,
  slug: 3,
  suffix: 4,
  name: 5,
};

function better(a: RoutingDecision, b: RoutingDecision): RoutingDecision {
  return TIER_ORDER[a.matchedBy] <= TIER_ORDER[b.matchedBy] ? a : b;
}

export interface RoutingBackendCatalog {
  backend: string;
  models: RoutingModelEntry[];
}

/** Resolve which backend serves a requested model. Returns null when nothing matches. */
export function resolveModelRouting(
  requested: string,
  settings: RoutingSettings,
  catalogs: ReadonlyArray<RoutingBackendCatalog>,
): RoutingDecision | null {
  const r = norm(requested);
  if (!r) return null;

  // 1. Rules: exact beats suffix beats wildcard; earlier rule wins ties.
  let ruleHit: RoutingDecision | null = null;
  for (const rule of settings.rules) {
    const tier = ruleTier(requested, rule.match);
    if (!tier) continue;
    const target = ruleTargetDecision(rule, catalogs, requested);
    if (!target) continue;
    const decision: RoutingDecision = { ...target, matchedBy: (`rule-${tier}` as MatchedBy) };
    ruleHit = ruleHit ? better(ruleHit, decision) : decision;
    if (ruleHit.matchedBy === "rule-exact") break;
  }
  if (ruleHit) return ruleHit;

  // 2. Auto-match over catalogs, honoring harnessPriority order.
  const ordered = orderBackends(catalogs, settings.harnessPriority);
  let auto: { decision: RoutingDecision; rank: number } | null = null;
  for (let rank = 0; rank < ordered.length; rank++) {
    for (const model of ordered[rank]!.models) {
      const m = matchTier(r, model);
      if (!m) continue;
      const decision: RoutingDecision = {
        id: model.id,
        backend: model.backend,
        backendModel: model.backendModel,
        matchedBy: m,
      };
      if (!auto || TIER_ORDER[decision.matchedBy] < TIER_ORDER[auto.decision.matchedBy]) {
        auto = { decision, rank };
      }
    }
  }
  return auto?.decision ?? null;
}

function ruleTargetDecision(
  rule: RoutingRule,
  catalogs: ReadonlyArray<RoutingBackendCatalog>,
  requested: string,
): Omit<RoutingDecision, "matchedBy"> | null {
  if (rule.model) {
    return { id: norm(requested), backend: rule.backend, backendModel: rule.model };
  }
  // Pick the backend's model matching the rule's `match` text (or the request).
  const catalog = catalogs.find((c) => c.backend === rule.backend);
  if (catalog) {
    const candidates = [rule.match, requested];
    for (const tier of ["exact", "suffix"] as const) {
      for (const candidate of candidates) {
        for (const model of catalog.models) {
          const t = matchTier(norm(candidate), model, tier);
          if (t) return { id: model.id, backend: model.backend, backendModel: model.backendModel };
        }
      }
    }
  }
  // No catalog entry matches: pass the requested id through so the backend
  // resolves it (a clear backend error beats silently not routing).
  return { id: norm(requested), backend: rule.backend, backendModel: requested };
}

function matchTier(
  r: string,
  model: RoutingModelEntry,
  maxTier?: "exact" | "suffix" | "name",
): "slug" | "suffix" | "name" | null {
  const id = norm(model.id);
  if (id === r || norm(model.backendModel) === r) return "slug";
  if (maxTier === "exact") return null;
  if (suffixOf(id) === r || suffixOf(norm(model.backendModel)) === r) return "suffix";
  if (maxTier && maxTier !== "name") return null;
  if (norm(model.name) === r) return "name";
  if (model.aliases?.some((a) => norm(a) === r)) return "name";
  return null;
}

function orderBackends(
  catalogs: ReadonlyArray<RoutingBackendCatalog>,
  priority: string[],
): ReadonlyArray<RoutingBackendCatalog> {
  const rank = (backend: string) => {
    const i = priority.indexOf(backend);
    return i >= 0 ? i : priority.length;
  };
  return [...catalogs].sort((a, b) => rank(a.backend) - rank(b.backend));
}
