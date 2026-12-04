import { describe, expect, it } from "vitest";

import { interpretTurnCompleted, mapToolUpdate } from "../src/backends/zcode.ts";
import type { ZcodeBackendConfig } from "../src/config.ts";
import { ZcodeBackend } from "../src/backends/zcode.ts";

describe("interpretTurnCompleted", () => {
  it("treats success (and an absent resultType) as end_turn", () => {
    expect(interpretTurnCompleted({ resultType: "success" })).toEqual({
      type: "stop",
      stopReason: "end_turn",
    });
    expect(interpretTurnCompleted({ response: "hi" })).toEqual({ type: "stop", stopReason: "end_turn" });
  });

  it("maps cancelled and max-turn results to stop reasons", () => {
    expect(interpretTurnCompleted({ resultType: "cancelled" })).toEqual({
      type: "stop",
      stopReason: "cancelled",
    });
    expect(interpretTurnCompleted({ resultType: "error_max_turns" })).toEqual({
      type: "stop",
      stopReason: "max_turn_requests",
    });
  });

  it("turns budget/execution/tool-call errors into failures, not end_turn", () => {
    const budget = interpretTurnCompleted({
      resultType: "error_max_budget",
      response: "You are out of usage",
    });
    expect(budget).toEqual({
      type: "error",
      code: "zcode_error_max_budget",
      message: "You are out of usage",
    });
    expect(interpretTurnCompleted({ resultType: "error_during_execution" })).toMatchObject({
      type: "error",
      code: "zcode_error_during_execution",
    });
    expect(interpretTurnCompleted({ resultType: "error_max_tool_calls" })).toMatchObject({
      type: "error",
      code: "zcode_error_max_tool_calls",
    });
  });
});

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

  it("turn.completed with an error resultType rejects instead of ending the turn", async () => {
    const backend = makeBackend();
    const anyBackend = backend as unknown as {
      handleNotification: (method: string, params: unknown) => void;
      sessions: Map<string, { sessionId: string; modelRef: string; pendingTurn?: { resolve: (t: unknown) => void; reject: (e: unknown) => void; onEvent: (u: unknown) => void } }>;
    };
    const turn = new Promise((resolve, reject) => {
      anyBackend.sessions.set("sess_budget", {
        sessionId: "sess_budget",
        modelRef: "opencode-go-chat/glm-5.3-flash",
        pendingTurn: { resolve, reject, onEvent: () => {} },
      });
    });
    anyBackend.handleNotification("session/event", {
      sessionId: "sess_budget",
      type: "turn.completed",
      payload: { resultType: "error_max_budget", response: "You are out of usage" },
    });
    await expect(turn).rejects.toThrow("You are out of usage");
  });

  it("session.closed rejects an active turn", async () => {
    const backend = makeBackend();
    const anyBackend = backend as unknown as {
      handleNotification: (method: string, params: unknown) => void;
      sessions: Map<string, { sessionId: string; modelRef: string; pendingTurn?: { resolve: (t: unknown) => void; reject: (e: unknown) => void; onEvent: (u: unknown) => void } }>;
    };
    const turn = new Promise((resolve, reject) => {
      anyBackend.sessions.set("sess_closed", {
        sessionId: "sess_closed",
        modelRef: "zai-api/GLM-5.3",
        pendingTurn: { resolve, reject, onEvent: () => {} },
      });
    });
    anyBackend.handleNotification("session/event", {
      sessionId: "sess_closed",
      type: "session.closed",
      payload: {},
    });
    await expect(turn).rejects.toThrow("closed before the turn finished");
  });

  it("a faulted session lifecycle rejects an active turn", async () => {    const backend = makeBackend();
    const anyBackend = backend as unknown as {
      handleNotification: (method: string, params: unknown) => void;
      sessions: Map<string, { sessionId: string; modelRef: string; pendingTurn?: { resolve: (t: unknown) => void; reject: (e: unknown) => void; onEvent: (u: unknown) => void } }>;
    };
    const turn = new Promise((resolve, reject) => {
      anyBackend.sessions.set("sess_closed", {
        sessionId: "sess_closed",
        modelRef: "zai-api/GLM-5.3",
        pendingTurn: { resolve, reject, onEvent: () => {} },
      });
    });
    anyBackend.handleNotification("session/event", {
      sessionId: "sess_closed",
      type: "session/lifecycle/changed",
      payload: { state: "faulted", lastError: { message: "runtime crashed" } },
    });
    await expect(turn).rejects.toThrow("runtime crashed");
  });
});
