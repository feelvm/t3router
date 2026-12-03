import { describe, expect, it } from "vitest";

import { mapToolUpdate } from "../src/backends/zcode.ts";
import type { ZcodeBackendConfig } from "../src/config.ts";
import { ZcodeBackend } from "../src/backends/zcode.ts";

describe("mapToolUpdate", () => {
  it("maps scheduled to pending", () => {
    const u = mapToolUpdate({ kind: "scheduled", toolCallId: "t1", toolName: "Bash", input: { cmd: "ls" } });
    expect(u).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "t1", name: "Bash", status: "pending" });
  });

  it("maps started to in_progress", () => {
    const u = mapToolUpdate({ kind: "started", toolCallId: "t1", toolName: "Bash" });
    expect(u).toMatchObject({ status: "in_progress" });
  });

  it("maps result to completed with output", () => {
    const u = mapToolUpdate({ kind: "result", toolCallId: "t1", toolName: "Bash", result: "out" });
    expect(u).toMatchObject({ status: "completed", rawOutput: "out" });
  });

  it("maps error to failed", () => {
    const u = mapToolUpdate({ kind: "error", toolCallId: "t1", toolName: "Bash", error: { message: "boom" } });
    expect(u).toMatchObject({ status: "failed" });
  });

  it("maps progress preview into rawOutput", () => {
    const u = mapToolUpdate({ kind: "progress", toolCallId: "t1", toolName: "Bash", outputPreview: "partial" });
    expect(u).toMatchObject({ status: "in_progress", rawOutput: "partial" });
  });
});

describe("ZcodeBackend.handleNotification", () => {
  function makeBackend() {
    const config: ZcodeBackendConfig = {};
    const backend = new ZcodeBackend(config, "/tmp/probe", () => {});
    return backend;
  }

  it("text_delta becomes agent_message_chunk", async () => {
    const backend = makeBackend();
    const events: unknown[] = [];
    // Access private handleNotification through the wire handler is covered by
    // the smoke test; here we verify the mapping logic directly via the
    // exported mapToolUpdate + a live-stream simulation through prompt-less path.
    // Simulate by calling the private method through any-cast.
    const anyBackend = backend as unknown as {
      handleNotification: (method: string, params: unknown) => void;
      sessions: Map<string, { sessionId: string; modelRef: string; pendingTurn?: { resolve: (t: unknown) => void; reject: (e: unknown) => void; onEvent: (u: unknown) => void } }>;
    };
    const turn = new Promise((resolve, reject) => {
      anyBackend.sessions.set("sess_x", {
        sessionId: "sess_x",
        modelRef: "zai-api/GLM-5.3-Flash",
        pendingTurn: { resolve, reject, onEvent: (u) => events.push(u) },
      });
    });
    anyBackend.handleNotification("session/event", {
      sessionId: "sess_x",
      type: "model.streaming",
      payload: { kind: "text_delta", delta: "OK" },
    });
    anyBackend.handleNotification("session/event", {
      sessionId: "sess_x",
      type: "turn.completed",
      payload: { response: "OK" },
    });
    const result = (await turn) as { stopReason: string };
    expect(events).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
    ]);
    expect(result.stopReason).toBe("end_turn");
  });

  it("turn.failed rejects with the error message", async () => {
    const backend = makeBackend();
    const anyBackend = backend as unknown as {
      handleNotification: (method: string, params: unknown) => void;
      sessions: Map<string, { sessionId: string; modelRef: string; pendingTurn?: { resolve: (t: unknown) => void; reject: (e: unknown) => void; onEvent: (u: unknown) => void } }>;
    };
    const turn = new Promise((resolve, reject) => {
      anyBackend.sessions.set("sess_y", {
        sessionId: "sess_y",
        modelRef: "zai-api/GLM-5.4",
        pendingTurn: { resolve, reject, onEvent: () => {} },
      });
    });
    anyBackend.handleNotification("session/event", {
      sessionId: "sess_y",
      type: "turn.failed",
      payload: { errorMessage: "no permission" },
    });
    await expect(turn).rejects.toThrow("no permission");
  });
});
