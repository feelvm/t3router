/**
 * OpenCode backend: proxies ACP to a persistent child `opencode acp` agent
 * (official ACP registry entry) via the shared ACP child connector.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { OpencodeBackendConfig } from "../config.ts";
import { AcpChildBackend } from "./acpChild.ts";

type RelayToParent = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export class OpencodeBackend extends AcpChildBackend {
  constructor(config: OpencodeBackendConfig, relayToParent: RelayToParent, log?: (line: string) => void) {
    super(
      {
        name: "opencode",
        command: config.command,
        args: config.args,
        // T3 Code's agent env may not carry the user's PATH (bun shims etc.),
        // so probe the common install locations too.
        commandCandidates: (exe) => [
          join(homedir(), ".bun", "bin", exe),
          join(homedir(), ".local", "bin", exe),
          join(process.env["LOCALAPPDATA"] ?? "", "Programs", "OpenCode", exe),
          join(process.env["LOCALAPPDATA"] ?? "", "opencode", exe),
        ],
      },
      relayToParent,
      log,
    );
  }
}
