/** The slice of the ACP v2 wire protocol the router needs. Shapes follow
 * T3 Code's `packages/effect-acp` generated schema (ACP spec v2). */

export interface AcpInitializeRequest {
  protocolVersion: number | string;
  clientCapabilities?: Record<string, unknown>;
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  mcpCapabilities?: { http?: boolean; sse?: boolean; acp?: boolean };
  sessionCapabilities?: {
    /** Supplying `{}` advertises `session/resume` support. */
    resume?: Record<string, never> | null;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export interface AcpInitializeResponse {
  /** ACP v2 wire shape: `info` is what T3 Code's client keys v2 detection on. */
  protocolVersion: number;
  info: { name: string; version?: string };
  /**
   * T3 Code's ACP v2 client reads capabilities here (not at `capabilities`).
   * The router advertises `session/resume` so a thread keeps working after T3
   * releases its idle provider session and respawns the router.
   */
  agentCapabilities?: AcpAgentCapabilities;
  authMethods: AcpAuthMethod[];
}

export interface AcpSessionNewRequest {
  cwd: string;
  mcpServers?: unknown[];
}

export interface AcpConfigSelectOption {
  value: string;
  name: string;
  description?: string | null;
}

/** ACP v2: a select's choices may be flat or grouped under headers. */
export interface AcpConfigSelectGroup {
  groupId: string;
  name: string;
  options: ReadonlyArray<AcpConfigSelectOption>;
}

export type AcpConfigSelectChoices =
  | ReadonlyArray<AcpConfigSelectOption>
  | ReadonlyArray<AcpConfigSelectGroup>;

export interface AcpConfigOption {
  configId: string;
  name: string;
  description?: string | null;
  category?: "mode" | "model" | "model_config" | "thought_level" | string | null;
  type: "select" | "boolean" | string;
  currentValue: string | boolean;
  options?: AcpConfigSelectChoices;
}

export interface AcpSessionNewResponse {
  sessionId: string;
  configOptions?: AcpConfigOption[];
}

export interface AcpPromptRequest {
  sessionId: string;
  prompt: AcpContentBlock[];
}

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: unknown; mimeType?: string }
  | { type: "audio"; source: unknown }
  | { type: "resource_link"; uri: string; name?: string }
  | { type: "resource"; resource: unknown }
  | { type: string; [k: string]: unknown };

export type AcpStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | string;

/** A single session/update notification payload ("update" field). */
export type AcpSessionUpdate =
  | { sessionUpdate: "agent_message_chunk"; content: AcpContentBlock }
  | { sessionUpdate: "agent_thought_chunk"; content: AcpContentBlock }
  | {
      sessionUpdate: "tool_call_update";
      toolCallId: string;
      name?: string | null;
      title?: string | null;
      kind?: string | null;
      status?: "pending" | "in_progress" | "completed" | "failed" | null;
      content?: unknown;
      rawInput?: unknown;
      rawOutput?: unknown;
      locations?: unknown;
    }
  | { sessionUpdate: "config_option_update"; configOptions: AcpConfigOption[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | {
      /**
       * ACP v2 foreground-state update. T3 Code's v2 client settles the
       * `session/prompt` call only after an `idle` state update for the
       * session, so agents must send one when a turn ends (a prompt response
       * alone leaves the thread spinning).
       */
      sessionUpdate: "state_update";
      state: "running" | "idle" | "requires_action" | string;
      stopReason?: string | null;
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | null;
      error?: unknown;
    }
  | { sessionUpdate: "usage_update"; used: number; size: number }
  | { sessionUpdate: "session_info_update"; [k: string]: unknown }
  | { sessionUpdate: string; [k: string]: unknown };

export interface AcpSessionUpdateNotification {
  sessionId: string;
  update: AcpSessionUpdate;
}

/** Agent→client request payloads we relay (subset). */
export interface AcpClientRequestBodies {
  "fs/read_text_file": { sessionId: string; path: string; limit?: number; line?: number };
  "fs/write_text_file": { sessionId: string; path: string; content: string };
  "session/request_permission": {
    sessionId: string;
    options: Array<{ optionId: string; name: string; kind?: string }>;
    toolCall: { toolCallId: string } & Record<string, unknown>;
  };
}

export const ERROR_INVALID_REQUEST = -32600;
export const ERROR_METHOD_NOT_FOUND = -32601;
export const ERROR_INTERNAL = -32603;
