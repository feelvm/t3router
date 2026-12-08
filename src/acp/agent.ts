/**
 * ACP agent-side dispatcher: maps incoming ACP methods onto ModelRouter
 * handlers and keeps the wire shapes right (v2 with v1 model-switch compat).
 */

import type { NdjsonRpc, JsonRpcRequest } from "../jsonrpc.ts";
import type { ModelRouter } from "../router.ts";

export function createAgentHandler(rpc: NdjsonRpc, router: ModelRouter) {
  return {
    async onRequest(req: JsonRpcRequest): Promise<unknown> {
      const params = (req.params ?? {}) as Record<string, unknown>;
      switch (req.method) {
        case "initialize":
          return router.handleInitialize();
        case "session/new":
          return router.handleSessionNew(params as { cwd?: string });
        case "session/list":
          return router.handleSessionList(params as { cwd?: string | null });
        case "session/close":
          return router.handleSessionClose(params as { sessionId?: string });
        case "session/set_config_option":
          return router.handleSetConfigOption(
            params as { sessionId?: string; configId?: string; value?: unknown },
          );
        case "session/set_model":
          return router.handleSetConfigOption({
            sessionId: params["sessionId"] as string | undefined,
            configId: "model",
            value: params["modelId"],
          });
        case "session/set_mode":
          // Modes are not modeled; accept and no-op so v1 clients stay happy.
          return {};
        case "session/prompt":
          return router.handleSessionPrompt(params as { sessionId?: string; prompt?: never[] });
        case "session/resume":
          return router.handleSessionResume(params as { sessionId?: string; cwd?: string });
        case "session/load":
          throw Object.assign(new Error("session/load is not supported by model-router; use session/resume"), {
            code: -32601,
          });
        case "authenticate":
          return {};
        default:
          throw Object.assign(new Error(`method not supported: ${req.method}`), { code: -32601 });
      }
    },
    async onNotification(n: { method: string; params?: unknown }) {
      const params = (n.params ?? {}) as Record<string, unknown>;
      switch (n.method) {
        case "session/cancel":
          await router.handleCancel(params);
          return;
        default:
          return;
      }
    },
    // Exposed for tests/entry wiring.
    rpc,
  };
}
