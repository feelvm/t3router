/**
 * Newline-delimited JSON-RPC connection over a stdio-like duplex.
 *
 * Two wire flavors:
 *  - "jsonrpc2": ACP standard — requests carry `jsonrpc: "2.0"`; we accept messages
 *    with or without it (T3 Code's client and most ACP agents include it).
 *  - "plain": the ZCode Protocol app-server — bare `{id, method, params}`; a
 *    `jsonrpc` key is rejected by its strict decoder.
 *
 * Both directions are supported: we can answer peer requests (server→client
 * calls like `fs/read_text_file`) and emit our own requests.
 */

export interface JsonRpcRequest {
  id: string | number;
  method: string;
  params?: unknown;
}
export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}
export interface JsonRpcResponse {
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type RpcPeer = {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export type IncomingHandler = {
  onRequest: (req: JsonRpcRequest) => Promise<unknown>;
  onNotification: (notification: JsonRpcNotification) => void;
};

/** A JSON-RPC error from the peer, with the human message unwrapped. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/**
 * Error envelopes arrive nested: ACP agents often carry another JSON-RPC
 * error as a string in `message`, and providers put the real text in
 * `message`, `error.message`, or `errorMessage`. Unwrap to a printable line
 * so the client shows "You are out of usage" rather than `{"code":...}`.
 */
function errorText(value: unknown, depth = 0): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return errorText(JSON.parse(trimmed) as unknown, depth + 1);
      } catch {
        // Not JSON after all; use the raw text.
      }
    }
    return trimmed || undefined;
  }
  if (value && typeof value === "object" && depth < 4) {
    const obj = value as Record<string, unknown>;
    const nested = errorText(obj.message ?? obj.errorMessage, depth + 1);
    if (nested) return nested;
    if (obj.error !== undefined) return errorText(obj.error, depth + 1);
  }
  return undefined;
}

export function rpcErrorMessage(error: unknown): string {
  const text = errorText(error);
  if (text) return text;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

const ERROR_CODES = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  internal: -32603,
} as const;

export class NdjsonRpc {
  private readonly peer: RpcPeer;
  private readonly flavor: "jsonrpc2" | "plain";
  private handler: IncomingHandler;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer?: NodeJS.Timeout }
  >();
  private closed = false;
  /** Applied to outgoing notification/request payloads (e.g. session id rewrites). */
  private outboundParamsRewriter?: (params: Record<string, unknown>) => Record<string, unknown>;

  constructor(
    peer: RpcPeer,
    flavor: "jsonrpc2" | "plain",
    handler: IncomingHandler,
    private readonly log?: (line: string) => void,
  ) {
    this.peer = peer;
    this.flavor = flavor;
    this.handler = handler;
    const stdout = peer.stdout as NodeJS.ReadableStream & { setEncoding: (e: string) => unknown };
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => this.onData(chunk));
    stdout.on("close", () => this.onClose());
    stdout.on("error", () => this.onClose());
    peer.on?.("exit", () => this.onClose());
  }

  setHandler(handler: IncomingHandler) {
    this.handler = handler;
  }

  setOutboundParamsRewriter(fn: (params: Record<string, unknown>) => Record<string, unknown>) {
    this.outboundParamsRewriter = fn;
  }

  private onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Connection closed while a request was pending"));
    }
    this.pending.clear();
  }

  get isClosed() {
    return this.closed;
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) void this.handleLine(line);
    }
  }

  private async handleLine(line: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.log?.(`[jsonrpc] dropping non-JSON line: ${line.slice(0, 200)}`);
      return;
    }
    const hasMethod = typeof msg.method === "string";
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasMethod && hasId) {
      // Peer request.
      const req: JsonRpcRequest = {
        id: msg.id as string | number,
        method: msg.method as string,
        params: msg.params,
      };
      try {
        const result = await this.handler.onRequest(req);
        this.sendRaw({ id: req.id, result: result ?? {} });
      } catch (err) {
        const e = err as { code?: number; message?: string; data?: unknown };
        this.sendRaw({
          id: req.id,
          error: {
            code: typeof e.code === "number" ? e.code : ERROR_CODES.internal,
            message: e.message ?? String(err),
            data: e.data,
          },
        });
      }
      return;
    }
    if (hasMethod) {
      this.handler.onNotification({ method: msg.method as string, params: msg.params });
      return;
    }
    if (hasId) {
      // Response to one of our requests.
      const p = this.pending.get(msg.id as string | number);
      if (!p) {
        this.log?.(`[jsonrpc] response for unknown id ${String(msg.id)}`);
        return;
      }
      clearTimeout(p.timer);
      this.pending.delete(msg.id as string | number);
      if (msg.error) {
        const error = msg.error as { code?: number; message?: string; data?: unknown };
        p.reject(new RpcError(rpcErrorMessage(error), error.code, error.data));
      } else p.resolve(msg.result);
      return;
    }
    this.log?.(`[jsonrpc] dropping unrecognized message: ${line.slice(0, 200)}`);
  }

  private sendRaw(payload: Record<string, unknown>) {
    if (this.closed) return;
    const line = JSON.stringify(payload);
    this.log?.(`[jsonrpc:${this.flavor}] -> ${line.slice(0, 300)}`);
    this.peer.stdin.write(line + "\n");
  }

  private rewrite(params: unknown): unknown {
    if (this.outboundParamsRewriter && params && typeof params === "object" && !Array.isArray(params)) {
      return this.outboundParamsRewriter(params as Record<string, unknown>);
    }
    return params;
  }

  /** Emit a notification (no id). */
  notify(method: string, params?: unknown) {
    const body: Record<string, unknown> =
      this.flavor === "jsonrpc2" ? { jsonrpc: "2.0", method, params } : { method, params };
    if (params !== undefined) body.params = this.rewrite(params);
    this.sendRaw(body);
  }

  /** Emit a request and await the peer's response. Pass null to wait without a deadline. */
  request<T = unknown>(method: string, params?: unknown, timeoutMs: number | null = 120_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Connection is closed"));

    const id = this.nextId++;
    const body: Record<string, unknown> =
      this.flavor === "jsonrpc2" ? { jsonrpc: "2.0", id, method, params } : { id, method, params };
    if (params !== undefined) body.params = this.rewrite(params);
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.sendRaw(body);
    });
  }

  /** Respond to a peer request (used by bridging code that captured the request). */
  respond(id: string | number, result: unknown) {
    this.sendRaw({ id, result: result ?? {} });
  }

  respondError(id: string | number, message: string, code = ERROR_CODES.internal) {
    this.sendRaw({ id, error: { code, message } });
  }

  /** Send a response for a peer request we captured for bridging (keeps wire flavor). */
  respondTo(req: JsonRpcRequest, result: unknown) {
    this.respond(req.id, result);
  }

  dispose() {
    this.onClose();
  }
}
