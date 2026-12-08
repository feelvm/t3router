/**
 * Antigravity backend: proxies ACP to `agy acp`, Google Antigravity's CLI,
 * using the machine's signed-in Gemini account. Models are discovered from a
 * probe session; request/response and permission traffic are relayed to T3 Code
 * like the OpenCode backend.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { AntigravityBackendConfig } from "../config.ts";
import { AcpChildBackend } from "./acpChild.ts";
import type { BackendModel } from "./types.ts";

type RelayToParent = (method: string, params: Record<string, unknown>) => Promise<unknown>;

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
};

/**
 * Gemini 4 Neon ships in the CLI but is only listed for GEMINI_API_KEY /
 * Application Default Credentials sessions, so Google-account (OAuth) sessions
 * get no Neon entry from `session/new`. Import it explicitly for now; if the
 * account cannot serve it, the backend reports the model-selection error.
 */
const IMPORTED_MODELS: BackendModel[] = Object.keys(EFFORT_LABELS).map((effort) => ({
  routerId: `gemini-4-neon-${effort}`,
  name: `Gemini 4 Neon (${EFFORT_LABELS[effort]})`,
  backendModel: `gemini-4-neon-${effort}`,
}));

export class AntigravityBackend extends AcpChildBackend {
  constructor(config: AntigravityBackendConfig, relayToParent: RelayToParent, log?: (line: string) => void) {
    super(
      {
        name: "antigravity",
        command: config.command,
        args: config.args,
        // `agy` installs under LOCALAPPDATA on Windows; probe it before PATH.
        commandCandidates: (exe) => [
          join(process.env["LOCALAPPDATA"] ?? "", "agy", "bin", exe),
          join(homedir(), ".local", "bin", exe),
        ],
        // `session/new` lists effort-qualified ids (e.g. gemini-4-hydrogen-high)
        // under `models.availableModels`; its config option only carries the
        // base family id.
        catalogSource: "available-models",
        // Antigravity switches effort-qualified models through session/set_model.
        modelSelection: "set-model",
        strictModelSelection: true,
        importedModels: IMPORTED_MODELS,
        filterConfigOptionUpdates: true,
      },
      relayToParent,
      log,
    );
  }
}
