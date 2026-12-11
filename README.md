# model-router

A standalone ACP (Agent Client Protocol) agent that sits **between T3 Code and your harnesses**: it
advertises one merged model catalog and routes each model to the harness that should serve it.

```
T3 Code (stock) ──ACP stdio──> model-router
                                 ├─ zcode       → `zcode app-server` (ZCode desktop CLI protocol)
                                 ├─ opencode    → `opencode acp` (official ACP agent)
                                 └─ antigravity → `agy acp` (Google Antigravity CLI, Gemini account)
```

No T3 Code changes, no fork: the router registers as an **ACP Registry → Local command** provider
instance in stock T3 Code, and the official mobile/web/desktop apps keep working unchanged.

## Routing

- **Rules** (`rules`): first match wins. `match` is case-insensitive against the requested model id;
  supports exact ids, suffix match (`glm-5.3-flash` matches `opencodego/glm-5.3-flash`), and
  trailing-`*` prefix wildcards (`deepseek*` also matches `opencodego/deepseek-v4.1-flash`).
- **Auto-match fallback** (`harnessPriority`): when no rule matches, backends are tried in priority
  order and the first one offering the model wins.
- **`onlyModels`** allowlist: advertise only models matching these patterns (exact, suffix after
  `/`, `glm*` prefix, `*free` suffix, `*deepseek*` contains). Everything else stays out of the
  picker but remains routable when explicitly requested (e.g. T3 Code custom models).
- **Display names and ids**: picker names are humanized ("GLM-5.4", "GLM-5.3 Flash",
  "DeepSeek V4.1 Flash (free)"); option values are `provider/leaf` ids such as
  `opencodego/glm-5.3-flash` and `google/gemini-4-neon`.
- **Per-model overrides**: an exact rule beats the family wildcard, so
  `{ "match": "glm-5.4", "backend": "opencode", "model": "opencode-go/glm-5.4" }` keeps
  `glm-5.4` on OpenCode Go while other `glm*` ids go to ZCode. The example config does the
  same for `glm-5.3` (`opencode-go/glm-5.3`).
- **ZCode builtin config mirror**: some ZCode installs keep `zcode-builtin.json` at
  `<app>/resources/config/provider/` while headless CLI runs look next to the CLI binary. The
  router mirrors the app's own copy to `<cliDir>/provider/` before spawning (additive,
  self-refreshing).
- **The advertised picker follows the rules**: each model is listed under the backend that routing
  actually decides on (grouped as "Z.ai (ZCode)" / "OpenCode" / "Antigravity" headers in T3 Code's
  picker), so what you pick is always what serves it. An id whose rule points elsewhere is not
  listed under the wrong backend; it stays reachable via the serving backend's own id or as a
  T3 Code custom model.
- **Reasoning levels**: models that advertise levels get a `thought_level` reasoning selector,
  learned per model by T3 Code's probe. That covers zcode/zai models, Antigravity Gemini families
  (whose effort-qualified ids are collapsed into one picker entry; choosing a level selects the
  matching `…-low/medium/high/xhigh` model), and OpenCode models (the catalog probe reads the
  child's per-model `effort` levels, and each prompt selects the chosen level before running).
  Non-choices (`none`, `default`) are hidden, and a model with no explicit selection runs at its
  strongest level (`max` where offered).
- If a rule matches but the backend has no such model, the id is passed through to the backend
  (a clear backend error beats silently not routing).

## Usage attribution

- Per-thread context usage (`used/size` gauge in T3 Code's composer) works for both backends:
  opencode relays its own `usage_update`; the zcode backend maps the app-server's
  `turn.completed` usage onto it.
- Billing always lands on the serving backend's account: zai models → your ZCode/z.ai login,
  `opencode-go/*` models → your OpenCode Go sub, Gemini models → the Google account signed into
  Antigravity. The router itself meters nothing.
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

- **ACP v2 initialization**: The router returns `info` for T3 Code's protocol detection and
  `capabilities.session: {}` to advertise the session lifecycle methods.
- **Electron**: T3 Code runs ACP agents under Electron with `ELECTRON_RUN_AS_NODE=1`; the zcode
  backend re-applies the flag for its own CLI child, and the opencode backend falls back through
  common install paths when PATH is stripped.
- **ACP v2 turn completion**: T3 Code's v2 client keeps `session/prompt` pending until the agent
  sends a `state_update` with `state: "idle"` for the session; the prompt response's `stopReason`
  alone does not settle the turn. The router emits that idle update (carrying the backend's stop
  reason) immediately before answering the prompt, so a finished output also finishes the thread.
- **Sessions resume across router restarts**: T3 Code releases idle provider sessions and kills the
  router process, then reopens the thread with `session/resume`. The router persists each session's
  backend native ids at `~/.model-router/sessions/` (a small JSON per session, pruned after two weeks). On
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
- **Model ids**: advertised ids are `provider/leaf` from the backend ref, keeping the model's
  upstream provider even when another harness serves it: `opencode-go/GLM-5.4` and
  `opencode-go-chat/GLM-5.3-Flash` both become `opencodego/…`; free OpenCode Zen models are
  `opencode/…`; Antigravity Gemini models are `google/…` (`google/gemini-4-neon`). T3 Code custom
  models may use the router id, its bare leaf, or the backend ref (`zai-api/GLM-5.3-Flash`);
  older name-shaped ids (`opencode go / glm-5.4`) still resolve by display name. Rules and
  allowlists without a namespace still match the leaf, so `glm*` keeps covering namespaced ids.
  `defaultModel` accepts either the full id or a bare leaf. Gemini reasoning is no longer baked
  into the advertised name/id; pick the level in the reasoning dropdown.
- zcode backend: sessions run in the ZCode CLI's app-server with your ZCode/z.ai login; the model
  catalog (incl. any providers wired into ZCode, e.g. OpenCode Go) is auto-discovered. Reasoning
  level defaults to `max` (zai-api models require one).
- opencode backend: a persistent child `opencode acp` process; models are discovered from a probe
  session; fs/terminal/permission requests are relayed to T3 Code. Prompts can run until OpenCode
  finishes, the turn is cancelled, or the backend disconnects. On Windows,
  `backends.opencode.command` can point directly to the CLI executable if a package-manager
  launcher fails to start it.
- antigravity backend: a persistent child `agy acp` process using the machine's signed-in Gemini
  account. The probe's effort-qualified ids (`gemini-4-hydrogen-high`, …) are collapsed into one
  model per family (`google/gemini-4-hydrogen`) with the levels offered in the reasoning selector;
  each turn switches to the matching effort-qualified id through `session/set_model`.
  Gemini 4 Neon is imported explicitly for now because Antigravity only lists it for
  `GEMINI_API_KEY` / Application Default Credentials sessions; selecting it on an account without
  access reports a failed turn instead of silently falling back. Set
  `backends.antigravity.command` if `agy` is not on PATH or under `%LOCALAPPDATA%\agy\bin`.
- Prompts are flattened to text in v1 (image/resource blocks are noted, not forwarded).
- T3 Code reattaches released ACP v2 sessions with `session/resume`. The router restores backend
  context while T3 Code retains the transcript it has already recorded.
- zcode sessions use the configured permission `mode` (default `yolo`) since headless permission
  prompts aren't answered in v1.

## Verified

- `opencodego/glm-5.3-flash` → zcode backend (`opencode-go-chat/glm-5.3-flash`, reasoning max) —
  streamed thought + text chunks, `end_turn`.
- `opencodego/deepseek-v4.1-flash` → opencode backend (`opencode-go/deepseek-v4.1-flash`) —
  streamed text, `end_turn`, usage update.
