/**
 * Human display names for advertised models: "GLM-5.4", "DeepSeek V4.1 Flash",
 * "DeepSeek V4.1 Flash (free)" — never raw ids.
 *
 * Family+version pairs keep their hyphen (`GLM-5.4`, `GPT-6 Luna`) while
 * qualifiers remain space separated (`GLM-5.3 Flash`).
 */

const OPENCODE_FAMILIES: Record<string, string> = {
  deepseek: "DeepSeek",
  glm: "GLM",
  gpt: "GPT",
  kimi: "Kimi",
  mimo: "Mimo",
  minimax: "MiniMax",
  qwen: "Qwen",
  gemini: "Gemini",
  grok: "Grok",
  muse: "Muse",
  beam: "Beam",
  flint: "Flint",
  hy3: "HY3",
  hy4: "HY4",
  iceman: "Iceman",
  longcat: "Longcat",
  nemotron: "Nemotron",
  seaglass: "Seaglass",
  tidepool: "Tidepool",
};

/** `GLM 5.4` → `GLM-5.4`, `GPT 6 Luna` → `GPT-6 Luna`. */
function keepFamilyVersionHyphen(name: string): string {
  return name.replace(/\b(GLM|GPT|Longcat) (\d)/g, "$1-$2");
}

/**
 * Advertised id leaf for a backend model ref: the last path segment, lowercased.
 * `opencode-go/GLM-5.4` → `glm-5.4`, `opencode/deepseek-v4.1-flash-free` →
 * `deepseek-v4.1-flash-free`.
 */
export function modelSlug(backendModel: string): string {
  return (backendModel.split("/").pop() ?? backendModel).trim().toLowerCase();
}

/**
 * Provider namespace in the advertised id. Models from the same upstream
 * provider get the same namespace even when different harnesses (zcode,
 * opencode) can serve them, so the picker never shows the same model twice
 * under harness-shaped names.
 */
const NAMESPACE_BY_PROVIDER: Record<string, string> = {
  "opencode-go": "opencodego",
  "opencode-go-chat": "opencodego",
  opencode: "opencode",
  "zai-api": "zai",
};

export function modelNamespace(backend: string, backendModel: string): string {
  const ref = backendModel.trim();
  if (ref.includes("/")) {
    const provider = ref.split("/")[0]!.trim().toLowerCase();
    if (provider) return NAMESPACE_BY_PROVIDER[provider] ?? provider;
  }
  // Antigravity models are Google models, even though its refs are bare
  // effort-qualified ids (`gemini-4-neon-high`).
  if (backend === "antigravity") return "google";
  return backend.trim().toLowerCase();
}

/**
 * Advertised router id: `provider/leaf`, e.g. `opencodego/glm-5.3-flash`,
 * `opencode/deepseek-v4.1-flash-free`, `google/gemini-4-neon`. The namespace
 * comes from the backend model ref, not the serving harness, so a model keeps
 * one id whether ZCode or OpenCode serves it.
 */
export function modelId(backend: string, backendModel: string): string {
  return `${modelNamespace(backend, backendModel)}/${modelSlug(backendModel)}`;
}

export function prettyModelName(backend: string, name: string, backendModel: string): string {
  // Antigravity's ACP already reports the display name ("Gemini 4 Neon (High)").
  if (backend === "antigravity") return name;
  if (backend === "zcode") {
    return keepFamilyVersionHyphen(
      name
        .replaceAll("-", " ")
        .trim()
        .replace(/\bglm\b/gi, "GLM")
        .replace(/\bgpt\b/gi, "GPT")
        .replace(/\bflash\b/gi, "Flash") || name,
    );
  }
  // opencode ids look like "opencode-go/deepseek-v4.1-flash" — derive from the slug.
  const slug = backendModel.split("/").pop() ?? backendModel;
  const words: string[] = [];
  let suffix = "";
  for (const token of slug.split("-")) {
    if (token === "free" || token === "contributor") {
      suffix = ` (${token})`;
      continue;
    }
    words.push(OPENCODE_FAMILIES[token] ?? (token.charAt(0).toUpperCase() + token.slice(1)));
  }
  return keepFamilyVersionHyphen(words.join(" ") + suffix);
}
