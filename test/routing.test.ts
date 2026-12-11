import { describe, expect, it } from "vitest";

import {
  matchesModelPattern,
  resolveModelRouting,
  type RoutingBackendCatalog,
  type RoutingSettings,
} from "../src/routing.ts";

const catalogs: RoutingBackendCatalog[] = [
  {
    backend: "zcode",
    models: [
      { id: "glm-5.3-flash", name: "GLM-5.3-Flash", backend: "zcode", backendModel: "zai-api/GLM-5.3-Flash" },
      { id: "glm-5.4", name: "GLM-5.4", backend: "zcode", backendModel: "zai-api/GLM-5.4" },
      { id: "kimi-k3.1-pro", name: "kimi-k3.1-pro", backend: "zcode", backendModel: "opencode-go-chat/kimi-k3.1-pro" },
    ],
  },
  {
    backend: "opencode",
    models: [
      {
        id: "deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        backend: "opencode",
        backendModel: "opencode-go/deepseek-v4.1-flash",
      },
      {
        id: "opencode go / glm-5.4",
        name: "GLM-5.4",
        backend: "opencode",
        backendModel: "opencode-go/glm-5.4",
      },
      {
        id: "opencode go / glm-5.3",
        name: "GLM-5.3",
        backend: "opencode",
        backendModel: "opencode-go/glm-5.3",
      },
      {
        id: "glm-5.3-flash-free",
        name: "GLM 5.3 Flash (free)",
        backend: "opencode",
        backendModel: "opencode/glm-5.3-flash-free",
        aliases: ["glm-5.3-flash free"],
      },
    ],
  },
];

const settings: RoutingSettings = {
  enabled: true,
  rules: [
    { match: "glm-5.3-flash", backend: "zcode" },
    { match: "deepseek*", backend: "opencode" },
  ],
  harnessPriority: ["zcode", "opencode"],
};

describe("resolveModelRouting", () => {
  it("rule wins over catalog order", () => {
    const d = resolveModelRouting("glm-5.3-flash", settings, catalogs);
    expect(d).toMatchObject({ backend: "zcode", backendModel: "zai-api/GLM-5.3-Flash", matchedBy: "rule-exact" });
  });

  it("rule wildcard routes deepseek to opencode", () => {
    const d = resolveModelRouting("DeepSeek-V4.1-Flash", settings, catalogs);
    expect(d).toMatchObject({ backend: "opencode", backendModel: "opencode-go/deepseek-v4.1-flash" });
  });

  it("exact GLM-5.4 rule routes the suffixed opencode option to opencode-go", () => {
    const s: RoutingSettings = {
      enabled: true,
      rules: [
        { match: "glm-5.4", backend: "opencode", model: "opencode-go/glm-5.4" },
        { match: "glm*", backend: "zcode" },
      ],
      harnessPriority: ["zcode", "opencode"],
    };
    const d = resolveModelRouting("opencode go / glm-5.4", s, catalogs);
    expect(d).toMatchObject({
      backend: "opencode",
      backendModel: "opencode-go/glm-5.4",
      matchedBy: "rule-suffix",
    });
  });

  it("exact GLM-5.3 rule keeps it on opencode-go ahead of the glm* wildcard", () => {
    const s: RoutingSettings = {
      enabled: true,
      rules: [
        { match: "glm-5.3", backend: "opencode", model: "opencode-go/glm-5.3" },
        { match: "glm*", backend: "zcode" },
      ],
      harnessPriority: ["zcode", "opencode"],
    };
    expect(resolveModelRouting("opencode go / glm-5.3", s, catalogs)).toMatchObject({
      backend: "opencode",
      backendModel: "opencode-go/glm-5.3",
      matchedBy: "rule-suffix",
    });
    expect(resolveModelRouting("glm-5.3", s, catalogs)).toMatchObject({
      backend: "opencode",
      backendModel: "opencode-go/glm-5.3",
      matchedBy: "rule-exact",
    });
  });

  it("wildcard prefix matches", () => {
    const d = resolveModelRouting("deepseek-v4.1-flash-lite", settings, catalogs);
    expect(d?.backend).toBe("opencode");
    expect(d?.matchedBy).toBe("rule-wildcard");
  });

  it("falls back to priority order when no rule matches", () => {
    const s = { ...settings, rules: [] };
    const d = resolveModelRouting("kimi-k3.1-pro", s, catalogs);
    expect(d).toMatchObject({ backend: "zcode", matchedBy: "slug" });
  });

  it("auto-match matches backendModel ref directly", () => {
    const s = { ...settings, rules: [] };
    const d = resolveModelRouting("zai-api/GLM-5.4", s, catalogs);
    expect(d).toMatchObject({ backend: "zcode", backendModel: "zai-api/GLM-5.4", matchedBy: "slug" });
  });

  it("matches by display name via aliases tier", () => {
    const s = { ...settings, rules: [] };
    const d = resolveModelRouting("deepseek v4.1 flash", s, catalogs);
    expect(d).toMatchObject({ backend: "opencode", matchedBy: "name" });
  });

  it("suffix match resolves sub-provider prefixed ids", () => {
    const s = { ...settings, rules: [] };
    const d = resolveModelRouting("glm-5.3-flash-free", s, catalogs);
    expect(d).toMatchObject({ backend: "opencode", backendModel: "opencode/glm-5.3-flash-free" });
  });

  it("returns null when nothing matches", () => {
    const s = { ...settings, rules: [] };
    expect(resolveModelRouting("gpt-9-nonexistent", s, catalogs)).toBeNull();
  });

  it("rule with exact backend catalog model resolves the backend ref", () => {
    const s: RoutingSettings = { enabled: true, rules: [{ match: "kimi*", backend: "zcode" }], harnessPriority: [] };
    const d = resolveModelRouting("kimi-k3.1-pro", s, catalogs);
    expect(d).toMatchObject({ backend: "zcode", backendModel: "opencode-go-chat/kimi-k3.1-pro" });
  });

  it("rule without catalog match passes the requested id through to the backend", () => {
    const s: RoutingSettings = { enabled: true, rules: [{ match: "kimi*", backend: "zcode" }], harnessPriority: [] };
    const d = resolveModelRouting("kimi", s, catalogs);
    expect(d).toMatchObject({ backend: "zcode", backendModel: "kimi" });
  });

  it("priority order breaks catalog ties", () => {
    const s = { ...settings, rules: [], harnessPriority: ["opencode", "zcode"] };
    const d = resolveModelRouting("glm-5.3-flash-free", s, catalogs);
    expect(d?.backend).toBe("opencode");
  });

  it("keeps wildcard rules working for provider-prefixed ids", () => {
    const namespaced: RoutingBackendCatalog[] = [
      {
        backend: "zcode",
        models: [
          {
            id: "opencodego/glm-5.3-flash",
            name: "GLM-5.3 Flash",
            backend: "zcode",
            backendModel: "opencode-go-chat/glm-5.3-flash",
          },
        ],
      },
      {
        backend: "opencode",
        models: [
          {
            id: "opencodego/deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash",
            backend: "opencode",
            backendModel: "opencode-go/deepseek-v4.1-flash",
          },
        ],
      },
      {
        backend: "antigravity",
        models: [
          {
            id: "google/gemini-4-neon",
            name: "Gemini 4 Neon",
            backend: "antigravity",
            backendModel: "gemini-4-neon",
          },
        ],
      },
    ];
    const s: RoutingSettings = {
      enabled: true,
      rules: [
        { match: "deepseek*", backend: "opencode" },
        { match: "gemini*", backend: "antigravity" },
        { match: "glm*", backend: "zcode" },
      ],
      harnessPriority: ["zcode", "opencode", "antigravity"],
    };

    expect(resolveModelRouting("opencodego/deepseek-v4.1-flash", s, namespaced)).toMatchObject({
      backend: "opencode",
      backendModel: "opencode-go/deepseek-v4.1-flash",
      matchedBy: "rule-wildcard",
    });
    expect(resolveModelRouting("google/gemini-4-neon", s, namespaced)).toMatchObject({
      backend: "antigravity",
      backendModel: "gemini-4-neon",
      matchedBy: "rule-wildcard",
    });
    expect(resolveModelRouting("opencodego/glm-5.3-flash", s, namespaced)).toMatchObject({
      backend: "zcode",
      backendModel: "opencode-go-chat/glm-5.3-flash",
      matchedBy: "rule-wildcard",
    });
  });

  it("matches allowlist patterns against the id leaf too", () => {
    expect(matchesModelPattern("opencodego/glm-5.3-flash", "glm*")).toBe(true);
    expect(matchesModelPattern("google/gemini-4-neon", "gemini-4-neon")).toBe(true);
    expect(matchesModelPattern("opencode/deepseek-v4.1-flash-free", "*deepseek*")).toBe(true);
    expect(matchesModelPattern("opencodego/glm-5.3-flash", "deepseek*")).toBe(false);
  });
});
