import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import { NdjsonRpc, rpcErrorMessage } from "../src/jsonrpc.ts";

describe("NdjsonRpc requests", () => {
  it("rejects requests without a deadline when the connection closes", async () => {
    const rpc = new NdjsonRpc({ stdin: new PassThrough(), stdout: new PassThrough() }, "jsonrpc2", {
      onRequest: async () => ({}),
      onNotification: () => {},
    });
    const pending = rpc.request("session/prompt", {}, null);
    rpc.dispose();

    await expect(pending).rejects.toThrow("Connection closed while a request was pending");
    await expect(rpc.request("session/prompt", {}, null)).rejects.toThrow("Connection is closed");
  });
});

describe("rpcErrorMessage", () => {
  it("unwraps nested JSON-RPC error envelopes", () => {
    const nested = JSON.stringify({
      code: -32603,
      message: "Internal error: You are out of usage.",
      data: { service: "session", errorName: "provider.quota", status: 429 },
    });
    expect(rpcErrorMessage({ code: -32603, message: nested })).toBe(
      "Internal error: You are out of usage.",
    );
  });

  it("handles provider-style error objects and errorMessage", () => {
    expect(rpcErrorMessage({ error: { message: "insufficient_quota" } })).toBe("insufficient_quota");
    expect(rpcErrorMessage({ errorMessage: "rate limited" })).toBe("rate limited");
  });

  it("falls back to a printable value for unknown shapes", () => {
    expect(rpcErrorMessage("plain failure")).toBe("plain failure");
    expect(rpcErrorMessage({ code: 42 })).toBe('{"code":42}');
  });
});
