import { describe, expect, it } from "vitest";

import { AntigravityBackend } from "../src/backends/antigravity.ts";
import { BackendError } from "../src/backends/types.ts";
import type { NdjsonRpc } from "../src/jsonrpc.ts";

type RequestCall = { method: string; params: Record<string, unknown> };

function fakeRpc(handler: (method: string, params: Record<string, unknown>) => unknown) {
  const calls: RequestCall[] = [];
  const rpc = {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return handler(method, params);
    },
    notify: () => {},
  };
  return { rpc: rpc as unknown as NdjsonRpc, calls };
}

function makeBackend(rpc: NdjsonRpc): AntigravityBackend {
  const backend = new AntigravityBackend({}, async () => ({}));
  Object.assign(backend, { rpc, starting: Promise.resolve() });
  return backend;
}

const AVAILABLE_MODELS = [
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
];

describe("AntigravityBackend", () => {
  it("collapses effort variants into one model with a reasoning selector", async () => {
    const { rpc } = fakeRpc((method) =>
      method === "session/new"
        ? {
            sessionId: "probe",
            models: { availableModels: AVAILABLE_MODELS },
            // Deliberately only the base family id: availableModels is the catalog.
            configOptions: [{ id: "model", type: "select", currentValue: "gemini-4-hydrogen", options: [] }],
          }
        : {},
    );
    const backend = makeBackend(rpc);

    const models = await backend.listModels();

    expect(models.map((m) => m.routerId)).toEqual([
      "google/gemini-4-hydrogen",
      "google/gemini-4-neon",
    ]);
    expect(models[0]).toMatchObject({
      name: "Gemini 4 Hydrogen",
      backendModel: "gemini-4-hydrogen",
      reasoningLevels: ["high", "xhigh"],
      defaultReasoningLevel: "high",
    });
    expect(models[1]).toMatchObject({
      name: "Gemini 4 Neon",
      backendModel: "gemini-4-neon",
      reasoningLevels: ["low", "medium", "high", "xhigh"],
      defaultReasoningLevel: "high",
    });
  });

  it("selects effort-qualified models through session/set_model before config options", async () => {
    const { rpc, calls } = fakeRpc((method) => (method === "session/new" ? { sessionId: "native-1" } : {}));
    const backend = makeBackend(rpc);

    await backend.createSession({ cwd: ".", backendModel: "gemini-4-hydrogen-xhigh" });

    const methods = calls.map((c) => c.method);
    expect(methods).toContain("session/set_model");
    expect(methods).not.toContain("session/set_config_option");
    expect(calls.find((c) => c.method === "session/set_model")?.params).toEqual({
      sessionId: "native-1",
      modelId: "gemini-4-hydrogen-xhigh",
    });
  });

  it("selects the default effort variant for a collapsed base model", async () => {
    const { rpc, calls } = fakeRpc((method) => (method === "session/new" ? { sessionId: "native-1" } : {}));
    const backend = makeBackend(rpc);

    await backend.createSession({ cwd: ".", backendModel: "gemini-4-neon" });

    expect(calls.find((c) => c.method === "session/set_model")?.params).toEqual({
      sessionId: "native-1",
      modelId: "gemini-4-neon-high",
    });
  });

  it("switches the effort variant when the reasoning level changes", async () => {
    const { rpc, calls } = fakeRpc((method) => {
      if (method === "session/new") return { sessionId: "native-1" };
      if (method === "session/prompt") return { stopReason: "end_turn" };
      return {};
    });
    const backend = makeBackend(rpc);
    const sessionId = await backend.createSession({ cwd: ".", backendModel: "gemini-4-neon" });

    await backend.prompt(sessionId, "hello", () => {}, { reasoningLevel: "xhigh" });

    const selections = calls
      .filter((c) => c.method === "session/set_model")
      .map((c) => c.params["modelId"]);
    expect(selections).toEqual(["gemini-4-neon-high", "gemini-4-neon-xhigh"]);
  });

  it("surfaces an unknown model instead of silently keeping the default", async () => {
    const { rpc } = fakeRpc((method) => {
      if (method === "initialize") return {};
      if (method === "session/new") return { sessionId: "native-1" };
      throw new Error("Unknown model ID: gemini-4-neon-high");
    });
    const backend = makeBackend(rpc);

    await expect(backend.createSession({ cwd: ".", backendModel: "gemini-4-neon-high" })).rejects.toBeInstanceOf(
      BackendError,
    );
  });
});
