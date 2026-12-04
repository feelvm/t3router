import { describe, expect, it } from "vitest";

import { rpcErrorMessage } from "../src/jsonrpc.ts";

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
