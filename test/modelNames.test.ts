import { describe, expect, it } from "vitest";
import { modelSlug, prettyModelName } from "../src/modelNames.ts";

describe("modelSlug", () => {
  it("returns the lowercased backend model leaf, without the provider prefix", () => {
    expect(modelSlug("opencode-go/GLM-5.4")).toBe("glm-5.4");
    expect(modelSlug("opencode/deepseek-v4.1-flash-free")).toBe("deepseek-v4.1-flash-free");
    expect(modelSlug("opencode-go-chat/glm-5.3-flash")).toBe("glm-5.3-flash");
    expect(modelSlug("gemini-4-neon-low")).toBe("gemini-4-neon-low");
  });
});

describe("prettyModelName", () => {
  it("keeps the family/version hyphen for zcode GLM models", () => {
    expect(prettyModelName("zcode", "glm-5.3-flash", "zai-api/GLM-5.3-Flash")).toBe(
      "GLM-5.3 Flash",
    );
    expect(prettyModelName("zcode", "glm-5.4", "zai-api/GLM-5.4")).toBe("GLM-5.4");
  });

  it("formats opencode-go GLM models as GLM-5.4", () => {
    expect(prettyModelName("opencode", "OpenCode Go / GLM-5.4", "opencode-go/glm-5.4")).toBe(
      "GLM-5.4",
    );
    expect(prettyModelName("opencode", "OpenCode Go / GLM-5.3", "opencode-go/glm-5.3")).toBe(
      "GLM-5.3",
    );
    expect(prettyModelName("opencode", "OpenCode Go / GLM-5.3-Flash", "opencode-go/glm-5.3-flash")).toBe(
      "GLM-5.3 Flash",
    );
  });

  it("keeps Antigravity's own display names", () => {
    expect(prettyModelName("antigravity", "Gemini 4 Hydrogen (High)", "gemini-4-hydrogen-high")).toBe(
      "Gemini 4 Hydrogen (High)",
    );
    expect(prettyModelName("antigravity", "Gemini 4 Neon (XHigh)", "gemini-4-neon-xhigh")).toBe(
      "Gemini 4 Neon (XHigh)",
    );
  });

  it("formats other opencode families and suffixes", () => {
    expect(
      prettyModelName("opencode", "OpenCode Go / DeepSeek V4.1 Flash 1017", "opencode-go/deepseek-v4.1-flash"),
    ).toBe("DeepSeek V4.1 Flash");
    expect(prettyModelName("opencode", "OpenCode / DeepSeek V4.1 Flash Free", "opencode/deepseek-v4.1-flash-free")).toBe(
      "DeepSeek V4.1 Flash (free)",
    );
    expect(prettyModelName("opencode", "OpenCode Go / GPT-6 Luna", "opencode-go/gpt-6-luna")).toBe(
      "GPT-6 Luna",
    );
  });
});
