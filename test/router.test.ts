import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ModelRouter } from "../src/router.ts";
import { createAgentHandler } from "../src/acp/agent.ts";
import type { NdjsonRpc } from "../src/jsonrpc.ts";
import type { Backend, BackendTurn } from "../src/backends/types.ts";

const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];

function fakeRpc(): NdjsonRpc {
  return {
    notify: (method: string, params: Record<string, unknown>) => {
      notifications.push({ method, params });
    },
    request: async () => ({}),
  } as unknown as NdjsonRpc;
}

function fakeBackend(stopReason: BackendTurn["stopReason"]): Backend {
  return {
    name: "fake",
    ensureStarted: async () => {},
    listModels: async () => [],
    createSession: async () => "fake-session",
    prompt: async (_sessionId, _text, onEvent) => {
      onEvent({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      return { stopReason };
    },
    cancel: async () => {},
    dispose: async () => {},
  };
}

describe("ModelRouter turn completion", () => {
  let home: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let router: ModelRouter | undefined;

  beforeEach(() => {
    notifications.length = 0;
    home = mkdtempSync(join(tmpdir(), "model-router-test-"));
    previousHome = process.env["HOME"];
    previousUserProfile = process.env["USERPROFILE"];
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
  });

  afterEach(async () => {
    await router?.dispose();
    router = undefined;
    if (previousHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = previousHome;
    if (previousUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = previousUserProfile;
    rmSync(home, { recursive: true, force: true });
  });

  function makeRouter(): ModelRouter {
    const configPath = join(home, "router.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        backends: { zcode: { enabled: false }, opencode: { enabled: false }, antigravity: { enabled: false } },
        rules: [{ match: "test-model", backend: "fake", model: "fake/model" }],
        staticModels: [{ id: "test-model", name: "Test Model", backend: "fake", backendModel: "fake/model" }],
        defaultModel: "test-model",
        harnessPriority: ["fake"],
      }),
    );
    return new ModelRouter(fakeRpc(), configPath, () => {});
  }

  it("advertises baseline session methods in the ACP v2 initialize response", async () => {
    router = makeRouter();
    const handler = createAgentHandler(fakeRpc(), router);
    const init = await handler.onRequest({ id: 1, method: "initialize" });
    expect(init).toMatchObject({ protocolVersion: 2, info: { name: "model-router" }, capabilities: { session: {} } });
  });

  it("emits an idle state_update so ACP v2 clients can settle the prompt", async () => {
    router = makeRouter();
    (router as unknown as { backends: Map<string, Backend> }).backends.set("fake", fakeBackend("end_turn"));
    const { sessionId } = await router.handleSessionNew({ cwd: home });

    const result = await router.handleSessionPrompt({
      sessionId,
      prompt: [{ type: "text", text: "hello" }],
    });

    expect(result).toEqual({ stopReason: "end_turn" });
    expect(notifications).toContainEqual({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      },
    });
    // The idle update must be the last thing the client sees before the prompt response.
    expect(notifications.at(-1)?.params).toMatchObject({
      sessionId,
      update: { sessionUpdate: "state_update", state: "idle" },
    });
  });

  it("preserves non-success stop reasons in the idle update", async () => {
    router = makeRouter();
    (router as unknown as { backends: Map<string, Backend> }).backends.set("fake", fakeBackend("cancelled"));
    const { sessionId } = await router.handleSessionNew({ cwd: home });

    await router.handleSessionPrompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });

    expect(notifications.at(-1)?.params).toMatchObject({
      update: { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" },
    });
  });

  it("resumes a persisted backend session after the router restarts", async () => {
    const calls: string[] = [];
    router = makeRouter();
    const firstBackend = fakeBackend("end_turn");
    firstBackend.createSession = async () => {
      calls.push("create");
      return "native-1";
    };
    firstBackend.closeSession = async (id) => { calls.push(`close:${id}`); };
    (router as unknown as { backends: Map<string, Backend> }).backends.set("fake", firstBackend);
    const { sessionId } = await router.handleSessionNew({ cwd: home });
    await router.handleSessionPrompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
    const firstHandler = createAgentHandler(fakeRpc(), router);
    await firstHandler.onRequest({ id: 2, method: "session/close", params: { sessionId } });
    await router.dispose();

    // Simulate T3 Code releasing the idle provider session and spawning a new
    // router process for the same thread.
    router = makeRouter();
    const secondBackend = fakeBackend("end_turn");
    secondBackend.createSession = async () => {
      calls.push("create-again");
      return "native-2";
    };
    secondBackend.resumeSession = async (opts) => {
      calls.push(`resume:${opts.sessionId}:${opts.backendModel}`);
    };
    (router as unknown as { backends: Map<string, Backend> }).backends.set("fake", secondBackend);

    const secondHandler = createAgentHandler(fakeRpc(), router);
    const listed = await secondHandler.onRequest({ id: 3, method: "session/list", params: { cwd: home } });
    expect(listed).toEqual({ sessions: [{ sessionId, cwd: home }] });
    const resumed = await secondHandler.onRequest({
      id: 4,
      method: "session/resume",
      params: { sessionId, cwd: home, replayFrom: { type: "start" } },
    });
    expect(resumed).toMatchObject({ configOptions: [{ currentValue: "test-model" }] });

    await router.handleSessionPrompt({ sessionId, prompt: [{ type: "text", text: "again" }] });

    expect(calls).toEqual(["create", "close:native-1", "resume:native-1:fake/model"]);
  });

  it("advertises provider/leaf ids and puts reasoning on the thought_level option", async () => {
    router = makeRouter();
    let promptOpts: { reasoningLevel?: string } | undefined;
    const backend = fakeBackend("end_turn");
    backend.listModels = async () => [
      {
        routerId: "opencodego/glm-5.3-flash",
        name: "glm-5.3-flash",
        backendModel: "opencode-go/glm-5.3-flash",
        reasoningLevels: ["none", "low", "high", "max", "default"],
        defaultReasoningLevel: "default",
      },
    ];
    backend.prompt = async (_sessionId, _text, onEvent, opts) => {
      promptOpts = opts;
      onEvent({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      return { stopReason: "end_turn" };
    };
    const internals = router as unknown as {
      backends: Map<string, Backend>;
      catalog: unknown[];
      catalogPromise: Promise<unknown> | null;
    };
    internals.backends.set("fake", backend);
    // Rebuild after injecting the backend (the constructor warmed the catalog
    // with every real backend disabled).
    internals.catalog = [];
    internals.catalogPromise = null;
    const { sessionId } = await router.handleSessionNew({ cwd: home });

    const result = await router.handleSetConfigOption({
      sessionId,
      configId: "model",
      value: "opencodego/glm-5.3-flash",
    });

    const modelOption = result.configOptions.find((option) => option.configId === "model");
    expect(modelOption?.options).toContainEqual(
      expect.objectContaining({
        options: expect.arrayContaining([
          expect.objectContaining({ value: "opencodego/glm-5.3-flash", name: "GLM-5.3 Flash" }),
        ]),
      }),
    );
    expect(result.configOptions.find((option) => option.configId === "thought_level")).toMatchObject({
      category: "thought_level",
      currentValue: "max",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    });

    // With no explicit selection, prompts run at the strongest level, not the
    // provider's vague default.
    await router.handleSessionPrompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
    expect(promptOpts).toEqual({ reasoningLevel: "max" });
  });

  it("migrates an old effort-qualified Gemini id to the collapsed model and level", async () => {
    router = makeRouter();
    const backend = fakeBackend("end_turn");
    backend.listModels = async () => [
      {
        routerId: "google/gemini-4-neon",
        name: "Gemini 4 Neon",
        backendModel: "gemini-4-neon",
        reasoningLevels: ["low", "medium", "high", "xhigh"],
        defaultReasoningLevel: "high",
      },
    ];
    const internals = router as unknown as {
      backends: Map<string, Backend>;
      catalog: unknown[];
      catalogPromise: Promise<unknown> | null;
    };
    internals.backends.set("antigravity", backend);
    internals.catalog = [];
    internals.catalogPromise = null;
    const { sessionId } = await router.handleSessionNew({ cwd: home });

    const result = await router.handleSetConfigOption({
      sessionId,
      configId: "model",
      value: "gemini-4-neon-low",
    });

    expect(result.configOptions.find((option) => option.configId === "model")).toMatchObject({
      currentValue: "google/gemini-4-neon",
    });
    expect(result.configOptions.find((option) => option.configId === "thought_level")).toMatchObject({
      currentValue: "low",
    });
  });

  it("creates a usable session when resuming an unknown session id", async () => {
    router = makeRouter();
    (router as unknown as { backends: Map<string, Backend> }).backends.set("fake", fakeBackend("end_turn"));

    const resumed = await router.handleSessionResume({ sessionId: "r-unknown", cwd: home });
    expect(resumed.configOptions[0]?.currentValue).toBe("test-model");

    const result = await router.handleSessionPrompt({
      sessionId: "r-unknown",
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(result).toEqual({ stopReason: "end_turn" });
  });
});
