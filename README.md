# model-router

A standalone ACP (Agent Client Protocol) agent that sits **between T3 Code and your harnesses**: it
advertises one merged model catalog and routes each model to the harness that should serve it.

```
T3 Code (stock) ──ACP stdio──> model-router
                                 ├─ zcode    → `zcode app-server` (ZCode desktop CLI protocol)
                                 └─ opencode → `opencode acp` (official ACP agent)
```

No T3 Code changes, no fork: the router registers as an **ACP Registry → Local command** provider
instance in stock T3 Code, and the official mobile/web/desktop apps keep working unchanged.

## Routing

- **Rules** (`rules`): first match wins. `match` is case-insensitive against the requested model id;
  supports exact ids, suffix match (`glm-5.3-flash` matches `zai/glm-5.3-flash`), and trailing-`*`
  prefix wildcards (`deepseek*`).
- **Auto-match fallback** (`harnessPriority`): when no rule matches, backends are tried in priority
  order and the first one offering the model wins.
- **`onlyModels`** allowlist: advertise only models matching these patterns (exact, suffix after
  `/`, `glm*` prefix, `*free` suffix, `*deepseek*` contains). Everything else stays out of the
  picker but remains routable when explicitly requested (e.g. T3 Code custom models).
- **Display names**: picker names are humanized ("GLM-5.4", "GLM-5.3 Flash",
  "DeepSeek V4.1 Flash (free)"); the raw ids stay as option values for routing.
- **Per-model overrides**: an exact rule beats the family wildcard, so
  `{ "match": "glm-5.4", "backend": "opencode", "model": "opencode-go/glm-5.4" }` keeps
  `glm-5.4` on OpenCode Go while other `glm*` ids go to ZCode. The example config does the
  same for `glm-5.3` (`opencode-go/glm-5.3`).
- **ZCode builtin config mirror**: some ZCode installs keep `zcode-builtin.json` at
  `<app>/resources/config/provider/` while headless CLI runs look next to the CLI binary. The
  router mirrors the app's own copy to `<cliDir>/provider/` before spawning (additive,
  self-refreshing).
- **The advertised picker follows the rules**: each model is listed under the backend that routing
  actually decides on (grouped as "Z.ai (ZCode)" / "OpenCode" headers in T3 Code's picker), so what
  you pick is always what serves it. An id whose rule points elsewhere is not listed under the
  wrong backend; it stays reachable via the serving backend's own id or as a T3 Code custom model.
- **Reasoning levels**: zcode/zai models expose a `low/high/max` reasoning selector (learned per
  model by T3 Code's probe); opencode models use the child agent's defaults.
- If a rule matches but the backend has no such model, the id is passed through to the backend
  (a clear backend error beats silently not routing).

## Usage attribution

- Per-thread context usage (`used/size` gauge in T3 Code's composer) works for both backends:
  opencode relays its own `usage_update`; the zcode backend maps the app-server's
  `turn.completed` usage onto it.
- Billing always lands on the serving backend's account: zai models → your ZCode/z.ai login,
  `opencode-go/*` models → your OpenCode Go sub. The router itself meters nothing.
- T3 Code's Usage page aggregates native drivers only, so the Router instance won't get a row
  there; z.ai-side totals live in the z.ai console.
- For fully separate rows/thread labels, run two router instances with `onlyBackend` set:
  `"onlyBackend": "zcode"` in one config, `"onlyBackend": "opencode"` in another, one ACP
  instance per config.

## Setup

1. Build:
   ```
   npm install
   npm run build        # → dist/acp.mjs
   npm test             # unit tests
   npm run smoke        # end-to-end against real backends (uses your subs' quota!)
   ```
2. Config at `~/.model-router/router.json` (copy `router.example.json`). Defaults live in
   `src/config.ts`. Backend paths (`zcode.cliPath`), permission mode, reasoning level, hidden models
   and a default model are all configurable.
3. T3 Code → Settings → Providers → Add provider → **ACP Registry** → source **Local command**:
   - Executable: `node`
   - Arguments: `C:\Users\feel\source\repos\model-router\dist\acp.mjs`
   - (optional) `--config C:\path\to\router.json`

## Notes

- **ACP v2 detection quirk**: T3 Code's client detects v2 agents by the presence of `info` in the
  initialize response. Without it, the whole session is treated as v1, config-option
  normalization is skipped, and the runtime crashes reading the model catalog — the instance ends
  up with no discovered models. The router therefore returns `{protocolVersion: 2, info: {...},
  authMethods: []}` and no `capabilities.session`.
- **Electron**: T3 Code runs ACP agents under Electron with `ELECTRON_RUN_AS_NODE=1`; the zcode
  backend re-applies the flag for its own CLI child, and the opencode backend falls back through
  common install paths when PATH is stripped.
- **ACP v2 turn completion**: T3 Code's v2 client keeps `session/prompt` pending until the agent
  sends a `state_update` with `state: "idle"` for the session; the prompt response's `stopReason`
  alone does not settle the turn. The router emits that idle update (carrying the backend's stop
  reason) immediately before answering the prompt, so a finished output also finishes the thread.
- **Sessions resume across router restarts**: T3 Code releases idle provider sessions and kills the
  router process, then reopens the thread with `session/resume`. The router advertises that
  capability (`agentCapabilities.sessionCapabilities.resume`) and persists each session's backend
  native ids at `~/.model-router/sessions/` (a small JSON per session, pruned after two weeks). On
  resume the next prompt reattaches the backend conversation (`session/resume` for both OpenCode and
  ZCode) instead of starting over. If a backend cannot resume (session expired, worktree moved,
  backend removed), the router logs it and starts a fresh backend session for that thread.
- **Model switches in place**: when a thread switches between models served by the same backend, the
  existing backend session is kept and its model is updated rather than recreated.
- **Diagnostics**: the router always logs to `~/.model-router/router.log` (truncated at 2MB).
  When a turn fails in T3 Code, check this file first — `--verbose` additionally mirrors the log
  to stderr.
- **Failed turns are errors**: provider failures (quota/usage exhausted, auth, budget) reject the
  ACP prompt with the provider's own message, so T3 Code shows a failed turn instead of a clean
  `end_turn`. ZCode turns with an error `resultType`, a closed/faulted session, or no events for
  10 minutes (configurable via `backends.zcode.turnIdleTimeoutMs`) are reported the same way.
- **Catalog cache**: backends' model catalogs are cached at `~/.model-router/catalog-cache.json`
  (6h TTL, stale-while-revalidate) so every T3 Code probe/respawn answers `session/new` in
  milliseconds. Delete the file to force a rebuild.
- **Model ids**: the advertised ids are the backends' labels lowercased (e.g. `glm-5.3-flash`,
  `glm-5.4`, `deepseek-v4.1-flash`). T3 Code custom models may use either the router id or the backend ref
  (`zai-api/GLM-5.3-Flash`) — both resolve. Reasoning effort is fixed by `zcode.reasoningLevel`
  in `router.json` (custom-model capability settings are not forwarded in v1).
- zcode backend: sessions run in the ZCode CLI's app-server with your ZCode/z.ai login; the model
  catalog (incl. any providers wired into ZCode, e.g. OpenCode Go) is auto-discovered. Reasoning
  level defaults to `max` (zai-api models require one).
- opencode backend: a persistent child `opencode acp` process; models are discovered from a probe
  session; fs/terminal/permission requests are relayed to T3 Code.
- Prompts are flattened to text in v1 (image/resource blocks are noted, not forwarded).
- `session/load` is not supported (`loadSession: false`); T3 Code resumes released sessions with
  `session/resume` instead, which the router implements without replaying history.
- zcode sessions use the configured permission `mode` (default `yolo`) since headless permission
  prompts aren't answered in v1.

## Verified

- `glm-5.3-flash` → zcode backend (`zai-api/GLM-5.3-Flash`, reasoning max) — streamed thought +
  text chunks, `end_turn`.
- `deepseek-v4.1-flash` → opencode backend (`opencode-go/deepseek-v4.1-flash`) — streamed text,
  `end_turn`, usage update.
