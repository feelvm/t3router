import type { AcpSessionUpdate } from "../acp/types.ts";

export interface BackendModel {
  /** Router-level advertised id (lowercase, user-facing). */
  routerId: string;
  name: string;
  backendModel: string;
  aliases?: string[];
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Reasoning effort levels the model accepts (zcode/zai models). */
  reasoningLevels?: ReadonlyArray<string>;
  defaultReasoningLevel?: string;
}

export interface BackendCreateSession {
  /** Absolute working directory for the session. */
  cwd: string;
  backendModel: string;
}

export interface BackendResumeSession extends BackendCreateSession {
  /** Native backend session id to reattach (persisted by the router). */
  sessionId: string;
}

export interface BackendTurn {
  /** Resolve when the turn reaches a terminal state. */
  stopReason:
    | "end_turn"
    | "max_tokens"
    | "max_turn_requests"
    | "refusal"
    | "cancelled"
    | string;
}

export type BackendEventHandler = (update: AcpSessionUpdate) => void;

/**
 * A backend harness connector. Sessions are router-scoped; the router assigns
 * its own session ids and stores backendSessionId per session.
 */
export interface Backend {
  readonly name: string;
  /** Start the underlying process/connection if needed. */
  ensureStarted(): Promise<void>;
  /** Discover the model catalog (cached by the caller). */
  listModels(): Promise<BackendModel[]>;
  /** Create a backend session bound to a model. Returns the backend session id. */
  createSession(opts: BackendCreateSession): Promise<string>;
  /**
   * Reattach a persisted backend session without replaying its history (ACP
   * `session/resume`). Optional: backends without persistence fall back to a
   * fresh session.
   */
  resumeSession?(opts: BackendResumeSession): Promise<void>;
  /** Switch the model of an existing backend session, if the harness allows it. */
  setModel?(sessionId: string, backendModel: string): Promise<void>;
  /**
   * Run one prompt turn. Emits ACP session updates via onEvent; resolves with
   * the terminal stop reason. Rejects on hard failures (connection lost etc.).
   */
  prompt(
    sessionId: string,
    text: string,
    onEvent: BackendEventHandler,
    opts?: { reasoningLevel?: string },
  ): Promise<BackendTurn>;
  /** Best-effort cancellation of the active turn. */
  cancel(sessionId: string): Promise<void>;
  /** Tear down the backend session (not fatal if unsupported). */
  closeSession?(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
}

export class BackendError extends Error {
  constructor(
    message: string,
    readonly code = "backend_error",
  ) {
    super(message);
  }
}
