import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { OpencodeBackend } from "../src/backends/opencode.ts";
import { NdjsonRpc } from "../src/jsonrpc.ts";

it("advertises provider/leaf ids and the child's per-model effort levels", async () => {
  const modelChoices = [
    { value: "opencode/deepseek-v4.1-flash-free", name: "OpenCode / DeepSeek V4.1 Flash Free" },
    { value: "opencode-go/deepseek-v4.1-flash", name: "OpenCode Go / DeepSeek V4.1 Flash 1017" },
    { value: "opencode-go/glm-5.3", name: "OpenCode Go / GLM-5.3" },
    { value: "opencode-go/glm-5.4", name: "OpenCode Go / GLM-5.4" },
  ];
  const levelsByModel: Record<string, string[]> = {
    "opencode/deepseek-v4.1-flash-free": ["none", "low", "high", "max", "default"],
    "opencode-go/deepseek-v4.1-flash": ["low", "high", "max", "default"],
    "opencode-go/glm-5.3": ["max", "default"],
    "opencode-go/glm-5.4": ["none", "low", "high", "max", "default"],
  };
  const effort = (levels: string[]) => ({
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: "default",
    options: levels.map((value) => ({ value, name: value })),
  });
  const modelOption = (currentValue: string) => ({
    id: "model",
    category: "model",
    type: "select",
    name: "Model",
    currentValue,
    options: modelChoices,
  });
  const rpc = {
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === "session/new") {
        return {
          sessionId: "probe",
          configOptions: [modelOption("opencode-go/glm-5.4"), effort(levelsByModel["opencode-go/glm-5.4"]!)],
        };
      }
      if (method === "session/set_config_option" && params["configId"] === "model") {
        const value = String(params["value"]);
        return {
          configOptions: [modelOption(value), effort(levelsByModel[value] ?? ["default"])],
        };
      }
      return {};
    },
    notify: () => {},
    dispose: () => {},
  };
  const backend = new OpencodeBackend({}, async () => ({}));
  Object.assign(backend, { rpc: rpc as unknown as NdjsonRpc, starting: Promise.resolve() });

  const models = await backend.listModels();

  expect(models.map((m) => m.routerId)).toEqual([
    "opencode/deepseek-v4.1-flash-free",
    "opencodego/deepseek-v4.1-flash",
    "opencodego/glm-5.3",
    "opencodego/glm-5.4",
  ]);
  expect(models.map((m) => m.name)).toEqual([
    "OpenCode / DeepSeek V4.1 Flash Free",
    "OpenCode Go / DeepSeek V4.1 Flash 1017",
    "OpenCode Go / GLM-5.3",
    "OpenCode Go / GLM-5.4",
  ]);
  expect(models.find((m) => m.routerId === "opencodego/glm-5.4")).toMatchObject({
    backendModel: "opencode-go/glm-5.4",
    reasoningLevels: ["low", "high", "max"],
    defaultReasoningLevel: "max",
  });
  expect(models.find((m) => m.routerId === "opencodego/glm-5.3")).toMatchObject({
    reasoningLevels: ["max"],
    defaultReasoningLevel: "max",
  });
  expect(models.find((m) => m.routerId === "opencode/deepseek-v4.1-flash-free")).toMatchObject({
    reasoningLevels: ["low", "high", "max"],
    defaultReasoningLevel: "max",
  });
});

it("applies the selected reasoning level before prompting", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const effort = {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: "default",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  };
  const rpc = {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "session/new") {
        return {
          sessionId: "native-1",
          configOptions: [
            {
              id: "model",
              category: "model",
              type: "select",
              name: "Model",
              currentValue: "opencode-go/glm-5.3",
              options: [],
            },
            effort,
          ],
        };
      }
      if (method === "session/set_config_option") return { configOptions: [effort] };
      if (method === "session/prompt") return { stopReason: "end_turn" };
      return {};
    },
    notify: () => {},
    dispose: () => {},
  };
  const backend = new OpencodeBackend({}, async () => ({}));
  Object.assign(backend, { rpc: rpc as unknown as NdjsonRpc, starting: Promise.resolve() });

  const sessionId = await backend.createSession({ cwd: ".", backendModel: "opencode-go/glm-5.3" });
  await backend.prompt(sessionId, "hi", () => {}, { reasoningLevel: "high" });

  const effortCall = calls.findIndex(
    (call) =>
      call.method === "session/set_config_option" &&
      call.params["configId"] === "effort" &&
      call.params["value"] === "high",
  );
  const promptCall = calls.findIndex((call) => call.method === "session/prompt");
  expect(effortCall).toBeGreaterThan(-1);
  expect(effortCall).toBeLessThan(promptCall);
});

it("keeps a quiet OpenCode prompt pending past 30 minutes and accepts cancellation", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const messages: Array<{ id?: number; method: string; params: unknown }> = [];
  stdin.on("data", (chunk: Buffer) => messages.push(JSON.parse(chunk.toString())));
  const rpc = new NdjsonRpc({ stdin, stdout }, "jsonrpc2", {
    onRequest: async () => ({}),
    onNotification: () => {},
  });
  const backend = new OpencodeBackend({}, async () => ({}));
  Object.assign(backend, { rpc, starting: Promise.resolve() });

  vi.useFakeTimers();
  try {
    const settled = vi.fn();
    const prompt = backend.prompt("native", "wait for a tool", () => {});
    void prompt.then(settled, settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(messages[0]?.method).toBe("session/prompt");

    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(settled).not.toHaveBeenCalled();

    await backend.cancel("native");
    expect(messages[1]).toMatchObject({ method: "session/cancel", params: { sessionId: "native" } });
    stdout.write(JSON.stringify({ id: messages[0]?.id, result: { stopReason: "cancelled" } }) + "\n");
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
  } finally {
    await backend.dispose();
    vi.useRealTimers();
  }
});
