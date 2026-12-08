import { readFileSync } from "node:fs";
import type { RoutingRule } from "./routing.ts";

export interface ZcodeBackendConfig {
  enabled?: boolean;
  /** Full path to zcode.cjs (defaults to the desktop app's bundled CLI). */
  cliPath?: string;
  /** Node executable used to run the CLI (defaults to process.execPath). */
  nodePath?: string;
  /** Session permission mode: plan | build | edit | yolo | guarded | auto. */
  mode?: "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";
  /** Default reasoning level applied to models that require one. */
  reasoningLevel?: string;
  /** Only advertise models from these provider refs (e.g. ["zai-api"]). */
  providers?: string[];
  /**
   * Fail a turn that receives no app-server events for this long (default 10
   * minutes) instead of waiting forever when a provider stalls or vanishes.
   */
  turnIdleTimeoutMs?: number;
}

export interface OpencodeBackendConfig {
  enabled?: boolean;
  /** Command that speaks ACP (defaults to "opencode"). */
  command?: string;
  args?: string[];
}

export interface AntigravityBackendConfig {
  enabled?: boolean;
  /** Command that speaks ACP (defaults to "agy"). */
  command?: string;
  args?: string[];
}

export interface RouterConfig {
  backends?: {
    zcode?: ZcodeBackendConfig;
    opencode?: OpencodeBackendConfig;
    antigravity?: AntigravityBackendConfig;
  };
  rules?: RoutingRule[];
  /** Backend priority used when no rule matches. */
  harnessPriority?: string[];
  /** Extra advertised models: {id, name, backend, backendModel}. */
  staticModels?: Array<{ id: string; name?: string; backend: string; backendModel: string }>;
  /** Hide models matching these patterns (same semantics as `onlyModels`; matches
   * both the advertised id and the backend model ref, e.g. "*deepseek-v4-pro"). */
  hiddenModels?: string[];
  /** Advertised as the initial selection for new sessions. */
  defaultModel?: string;
  /** Restrict this instance to a single backend (e.g. "zcode" or "opencode") —
   * used to run one router instance per backend for separate attribution. */
  onlyBackend?: string;
  /** Allowlist: advertise only models matching these patterns (exact, suffix
   * after "/", or trailing-* prefix). Unlisted models stay out of the picker
   * but remain routable when explicitly requested (custom models). */
  onlyModels?: string[];
}

export const DEFAULT_ZCODE_CLI = "C:/Users/feel/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs";

export function defaultConfig(): RouterConfig {
  return {
    backends: {
      zcode: { enabled: true, mode: "yolo", reasoningLevel: "max" },
      opencode: { enabled: true },
      antigravity: { enabled: true },
    },
    rules: [
      { match: "glm*", backend: "zcode" },
      { match: "deepseek*", backend: "opencode" },
      { match: "gemini*", backend: "antigravity" },
    ],
    harnessPriority: ["zcode", "opencode", "antigravity"],
  };
}

/** Deep-merge user config over defaults; unknown keys ignored. */
export function loadConfig(path: string): RouterConfig {
  const base = defaultConfig();
  let user: RouterConfig = {};
  try {
    user = JSON.parse(readFileSync(path, "utf8")) as RouterConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return base;
  }
  return {
    ...base,
    ...user,
    backends: {
      zcode: { ...base.backends?.zcode, ...user.backends?.zcode },
      opencode: { ...base.backends?.opencode, ...user.backends?.opencode },
      antigravity: { ...base.backends?.antigravity, ...user.backends?.antigravity },
    },
    rules: user.rules ?? base.rules,
    harnessPriority: user.harnessPriority ?? base.harnessPriority,
    staticModels: user.staticModels ?? [],
    hiddenModels: user.hiddenModels ?? [],
    defaultModel: user.defaultModel,
    onlyBackend: user.onlyBackend,
    onlyModels: user.onlyModels,
  };
}
