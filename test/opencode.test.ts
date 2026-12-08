import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { OpencodeBackend } from "../src/backends/opencode.ts";
import { NdjsonRpc } from "../src/jsonrpc.ts";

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
