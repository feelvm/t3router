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
 * Advertised id for a backend model ref: the last path segment, lowercased.
 * `opencode-go/GLM-5.4` → `glm-5.4`, `opencode/deepseek-v4.1-flash-free` →
 * `deepseek-v4.1-flash-free`. This keeps ids consistent across backends
 * (zcode, opencode, antigravity) instead of leaking the provider-prefixed
 * display name into the id.
 */
export function modelSlug(backendModel: string): string {
  return (backendModel.split("/").pop() ?? backendModel).trim().toLowerCase();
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
