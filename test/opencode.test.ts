import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { OpencodeBackend } from "../src/backends/opencode.ts";
import { NdjsonRpc } from "../src/jsonrpc.ts";

it("advertises provider/leaf ids instead of lowercased display names", async () => {
  const rpc = {
    request: async (method: string) => {
      if (method !== "session/new") return {};
      return {
        sessionId: "probe",
        configOptions: [
          {
            id: "model",
            type: "select",
            name: "Model",
            currentValue: "opencode-go/glm-5.4",
            options: [
              { value: "opencode/deepseek-v4.1-flash-free", name: "OpenCode / DeepSeek V4.1 Flash Free" },
              { value: "opencode-go/deepseek-v4.1-flash", name: "OpenCode Go / DeepSeek V4.1 Flash 1017" },
              { value: "opencode-go/glm-5.3", name: "OpenCode Go / GLM-5.3" },
              { value: "opencode-go/glm-5.4", name: "OpenCode Go / GLM-5.4" },
            ],
          },
        ],
      };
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
  expect(models.find((m) => m.routerId === "opencodego/glm-5.4")?.backendModel).toBe(
    "opencode-go/glm-5.4",
  );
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
