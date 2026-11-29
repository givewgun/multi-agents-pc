# Architecture

tandem = thin orchestration layer over two *headless agent CLIs*. It owns no model calls itself.

```mermaid
flowchart TD
  Caller["User / Claude Code / Antigravity"]
  Caller -- "CLI (bin/tandem.js)" --> CLI["src/cli.js"]
  Caller -- "MCP stdio (tandem mcp)" --> MCP["src/mcp.js"]

  CLI -- "route() — 0 tokens" --> Router["src/router.js"]
  MCP -- "route_task / callAndLog()" --> CLI

  CLI -- "callAndLog()" --> Agents["src/agents.js"]
  Agents -- "askGemini (-p argv | stream-json stdin)" --> Agy["agy CLI"]
  Agents -- "askClaude (claude -p via stdin)" --> Claude["claude CLI"]

  Agy -- "normalized result" --> Ledger["src/ledger.js (~/.tandem/ledger.jsonl)"]
  Claude -- "normalized result + rate_limit_event" --> Ledger
  Hooks["src/hooks.js (Stop + mode hooks)"] -- "direct interactive deltas" --> Ledger

  Ledger -- "summarize()" --> Consumers["CLI stats / Budget / Router / Dashboard"]
  Transcripts["src/transcripts.js"] -- "read native transcripts" --> Consumers
```

## Modules

| File | Role | Key exports |
|---|---|---|
| `bin/tandem.js` | entry, error → exit code | — |
| `src/cli.js` | arg parsing, commands, `callAndLog` (the one path every agent call takes) | `main`, `parseArgs`, `callAndLog` |
| `src/agents.js` | find binaries, build argv, parse output → **normalized result** | `askGemini`, `askClaude`, `ask`, `callOpts`, `lastJsonLine`, `streamResult`, `classifyFailure` |
| `src/proc.js` | spawn without shell, timeout + tree kill, `.cmd` shim guard | `run`, `which` |
| `src/router.js` | lead's `category` or weighted regex fallback, then pins + budget + partner rules | `RULES`, `CATEGORIES`, `route`, `checkCategory` |
| `src/ledger.js` | record build, append/read JSONL, cost math, aggregates | `makeRecord`, `appendRecord`, `readRecords`, `summarize`, `claudeEquivalentUsd` |
| `src/hooks.js` | Per-prompt hooks (`tandem hook <agent> prompt`: inject the mode + baton) and Stop hooks (`tandem hook claude\|gemini`): reconcile each session's transcript total vs. logged, log the delta as `tag: interactive`; `sweep` catches late-written tokens; installs the Claude hook | `runHook`, `modeInjection`, `promptHookOutput`, `reconcile`, `sweep`, `installClaudeHook`, `hookCommand`, `tandemCommand` |
| `src/baton.js` | Baton pass (ADR 0016): find the partner's recent session in this repo, `capSignal` (confirmed/maybe/null), build the fenced baton / offer / return note from transcript + `git`, `~/.tandem/baton-state.json`. Called from the per-prompt hook and `tandem baton` | `batonForPrompt`, `manualBaton`, `capSignal`, `buildBaton`, `buildReturnNote`, `findPartnerSession`, `extractSession` |
| `src/transcripts.js` | read native transcripts for `tandem show` + dashboard (no prompt copies) | `readTranscript`, `parseClaudeTranscript`, `parseGeminiTranscript` |
| `templates/antigravity-plugin/` | Antigravity side, installed to `~/.gemini/config/plugins/tandem/`: MCP (`ask_claude`), `Stop` + `PreInvocation` hooks, rule, `ask-claude` + `pair` + `tandem` skills | — |
| `src/usage.js` | plan-window snapshots (`~/.tandem/usage.json`): Gemini via free `agy /usage`, Claude from each call's `rate_limit_event` | `getUsage`, `storeSnapshot`, `parseAgyUsage`, `parseClaudeRateLimit` |
| `src/config.js` | defaults ⊕ `~/.tandem/config.json`, aliases, pricing | `loadConfig`, `setConfigValue`, `accessState`, `accessContext`, `resolve*Model` |
| `src/version.js` | single source of truth for package version (CLI `--version` + MCP `serverInfo`) | `VERSION` |
| `src/mcp.js` | MCP server, newline JSON-RPC 2.0, tools depend on `--expose` | `serve`, `explicitThread`, `reuseNote` |
| `src/init.js` | copy `templates/` into a project + MCP configs; `--global`: Antigravity plugin (`~/.gemini/config/plugins/tandem/`), `~/.claude/skills`, `~/.claude/settings.json` hooks (`Stop` + `UserPromptSubmit`), `claude mcp add --scope user` | `init`, `initGlobal` |
| `src/doctor.js` | install/auth/permission checks, `--live` pings | `doctor` |
| `src/dashboard/` | `server.js` (127.0.0.1 http, `/api/summary`) + single-file `index.html` | `startDashboard` |
| `src/bench/` | graded tasks (`tasks.js`), runner + router check (`run.js`) | `TASKS`, `bench`, `analyze` |
| `templates/` | files `init` installs (AGENTS.md, CLAUDE.md, skill, agy rule, handoff) | — |

## Contracts (don't break)

- **Normalized result** (agents.js `result()`): `{agent, model, ok, status, text, sessionId, usage{input,output,thinking,cacheRead,cacheWrite,total}, costUsd, durationMs, turns, access, denied[], error, stderr}`. `status ∈ ok|error|quota|auth|timeout|denied|missing`. `access ∈ read|edit|full`.
- **Partner access** ([ADR 0017](adr/0017-partner-access-levels.md)): user-only `config.partnerAccess` is `'read'|'edit'|'full'` (permanent, default `'edit'`) or `{value, until, then}` (timed via `tandem access <level> --for`, falls back to `then` or `'edit'` on expiry). `accessState(cfg)` → `{access, until}`; `accessFor(cfg, wantEdit)` caps the caller's edit request (`!wantEdit` → `'read'`); `accessContext(cfg, lead)` returns the per-prompt line (`null` at `'edit'`); `callOpts(agent, opts, cfg)` in `agents.js` enforces it (callers never pass `access`). `full` runs `--edit` calls in bypass mode (Claude `--dangerously-skip-permissions`, default `maxTurns` 100; agy `--mode accept-edits --dangerously-skip-permissions`) and skips `allowCommands`. `tandem access` and `tandem config set` refuse when `TANDEM_MANAGED` is set (speed bump, not a sandbox under `full`). Hook state appends `|<access>|<accessUntil>` to the `mode-state.json` key only when `access !== 'edit'`. Stored as `access` in the ledger (`null` for old/direct calls) and reported as `access: {access, until}` in `tandem stats --json`, MCP `tandem_stats`, and dashboard summary (plus a second line in `tandem mode` outside `solo`).
- **Ledger record v1** (ledger.js `makeRecord`): append-only JSONL. Add fields, never rename. Bump `v` on breaking change.
- **Mode** (`config.mode = {value: 'ask'|'free'|'solo', until}`; `modeState(cfg)` → `{mode, until}`, expired → ask). `soloBlock(cfg)` (message|null) is checked by MCP `ask_*`, CLI `ask`/`run`/`review`, `bench --agentic` team setups. `modeContext(cfg, lead)` is the per-prompt text (includes `accessContext` when non-default, even in `ask` mode); `modeInjection()` in `hooks.js` decides when to send it, keyed per session in `~/.tandem/mode-state.json` as `<mode>|<until>` plus `|<access>|<accessUntil>` when `access !== 'edit'` (`MODE_RESET` resets both). Reported as `mode` in `tandem_stats`, `tandem stats --json`, dashboard summary.
- **Baton** (`config.baton = {auto, maxChars, windowMin}`): `batonForPrompt(agent, hookPayload, cfg)` → text|null, appended to the mode text in the same hook output. Off when `auto: false` or mode `solo`; Gemini only at `invocationNum <= 1`. State `~/.tandem/baton-state.json`: `batons[{id, from, to, cwd(normCwd), fromSession, fromMtimeMs, signal, head, at, deliveredTo, returnAt, returnTo, returnDone}]`, `seen{"<agent>:<session>": {session, mtimeMs, baton|offer}}`. Injected transcript/git text sits inside `<tandem-baton-data>` (closing tag defanged). Gemini Stop hook stores `end{reason, error, at}` in `hook-state.json` (Antigravity transcripts don't record quota errors).
- **Summary shape** (`summarize`): consumed by the dashboard, MCP `tandem_stats` and the router. Change all three together. `budget` = `planBudget()`: `{warnAt, geminiQuotaHitAt, claude|gemini: {known, at, ageMs, source, status, fiveHour{used,resetsAt}, weekly{…}, other?, limits{fiveHour,weekly}, exhausted, warn}}`.
- **Router rule**: `{category, agent, model(alias), weight, re, reason}`. `category` names are shared with bench tasks. `general` (no match → gemini:neon) is a fallback, not a rule.
- **Route pick**: `{category, agent, model, reason, confidence, source: 'lead'|'rules', needsJudgment, alternatives, notes, partnerRequired, lead?, self?}`. `route(task, budget, {lead, pins, category})`: a valid `category` skips the regex; unknown ones throw.

## Agent CLI facts (verified 2026-11-23, agy 1.5.14, claude 2.1.330)

- `agy -p "<prompt>" --output-format json` → `{conversation_id,status,response,error,duration_seconds,num_turns,usage{input_tokens,output_tokens,thinking_tokens,cache_read_tokens,total_tokens},denied_actions[]}`.
- `agy --input-format stream-json --output-format stream-json` (no `-p`) reads `{"event":"user","message":{"content":...}}` from stdin, result in the `{"event":"result","result":{...}}` line.
- agy headless: no `--mode` = edits + commands soft-denied (exit 0, `denied_actions`). `--mode plan` is *not* read-only. `--mode accept-edits` = edits ok, commands still need `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`. Reads outside workspace denied. Re-checked on agy 1.5.15 (2026-11-23): `node --version` was denied without a rule in both modes.
- agy `--settings <json>` **replaces** the user's `permissions` block (allow, ask, deny) instead of merging it, so `mergeGeminiPermissions` carries the user's rules along. `command(X)` is a word-boundary prefix match per segment: `|`, `&&`, `;` split the command, so `npm test | tail` also needs `tail` (agy permissions docs, via Gemini research). The headless note tells agents to run granted commands bare.
- Headless agents can't verify by default: no test runs. `allowCommands` (user config) maps to Claude `--allowedTools Bash(p:*),PowerShell(p:*)` and agy `command(p)` on edit calls only (`commandGrants` in `ask()`), so the CLI, MCP and bench all get it. Claude needs both the Bash and PowerShell forms on Windows.
- Bypass mode (verified 2026-11-29): `claude -p --dangerously-skip-permissions` (haiku) and `agy -p --dangerously-skip-permissions --mode accept-edits` (flash-low) both ran `node --version` headless with zero denials.
- Antigravity app visibility (tested 2026-11-23 with the user): `agy -p --project <name>` is silently ignored; `--new-project` registers a project named after the cwd in the shared `~/.gemini/config/projects/`, and the app lists it, but the conversation stays in `antigravity-cli/` and the app shows "No conversations yet". Headless calls can't appear in the app. Use `tandem show` / dashboard Conversations.
- Plugin MCP servers are named `<plugin>_<server>` → tandem's is `tandem_tandem` (allow-rule `mcp(tandem_tandem/route_task)`). Antigravity spawns plugin MCP servers with `cwd` set to the plugin folder (`~/.gemini/config/plugins/tandem`), not the active workspace — `src/mcp.js` accepts an explicit `cwd` argument (and falls back to MCP `roots/list` when supported) so Claude/Gemini run in the real repo. Plugin hooks run in the CLI too. Antigravity hook events: `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop` (`~/.gemini/antigravity-cli/builtin/skills/agy-customizations/docs/hooks.md`). `PreInvocation` fires before *every* model call (not once per prompt) and injects via `{"injectSteps":[{"systemMessage":{"systemMessage":"…"}}]}`, which persists in the conversation; print `{}` for nothing. Claude Code `UserPromptSubmit` injects via `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"…"}}`. Antigravity Stop hooks must print `{"decision": …}` (anything but `"continue"` lets it stop) and the step's token counts are written *after* the hook fires (hence reconcile + sweep).
- One denied action makes headless agy end its turn with an empty answer → tandem prepends a headless note and retries once in the same conversation. Orchestrator gave up on denials more than Neon; prefer Neon for headless edits.
- Claude Code writes API failures into the transcript as `type: assistant`, `message.model: "<synthetic>"`, `isApiErrorMessage: true`, `error: "<code>"` (seen 2026-11-23: `authentication_failed`; the rate-limit code is unobserved, matched loosely). Antigravity `PreInvocation` payload adds `invocationNum`, `initialNumSteps` to the common fields (`conversationId`, `cwd`, `workspacePaths`, `transcriptPath`, `lastUserInput`); its `Stop` payload has `terminationReason` (`ERROR`, …) and `error`.
- `~/.tandem/` files: `baton-state.json` (ADR 0016), `ledger.jsonl`, `usage.json` (plan snapshots), `hook-state.json` (per-session logged totals, size/mtime), `mode-state.json` (per-session mode injection state), `threads.json` (`<cwd>\0<thread>` → partner session ids, explicit `thread` only; calls omitting `thread` start a fresh session with ledger `thread: null`), `config.json`.
- agy MCP tools in headless need `mcp(<server>/<tool>)` in `permissions.allow`. Antigravity may create an empty `~/.gemini/config/mcp_config.json` (treat as `{}`).
- `claude -p` reads prompt from stdin. tandem uses `--output-format stream-json --verbose`: final `{"type":"result",result,is_error,session_id,usage{…},total_cost_usd,num_turns,duration_ms,permission_denials[]}` plus `{"type":"rate_limit_event","rate_limit_info":{status,unifiedWindows:{five_hour,seven_day:{utilization,resetsAt(unix s)}}}}`. ~70k tokens overhead per call. `claude -p /usage` is NOT free (goes to the model).
- `agy -p /usage --output-format json` (0 tokens): `command.data.groups[{name:"Gemini Models"|"Claude and GPT models"|"Gemini 4 Argon", buckets[{id,window:"5h"|"weekly",remaining_fraction,reset_time}]}]`. Quota is consumed in proportion to token cost.

## Extending

- New agent (e.g. Codex): add `askX` in agents.js returning the normalized result, a case in `ask()`, aliases in config.js, MCP tool in mcp.js. The ledger and dashboard work unchanged.
- New route category: add rule in router.js, add ≥1 bench task with the same `category`, run `tandem bench`, update README table.
- New command: add `cmdX` in cli.js + HELP line. Lazy-import heavy modules.

Decisions and their reasons: [adr/](adr/README.md).
