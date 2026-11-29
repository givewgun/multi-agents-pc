# 0017. Partner access levels

- **Date:** 2026-11-29
- **Status:** accepted

## Context

[ADR 0003](0003-read-only-default.md) made delegated calls read-only by default and edit-only under `--edit` (shell commands denied unless explicitly listed in `allowCommands`). That keeps reviews and small edits safe, but limits the partner to tests, review, or unverified edits — it cannot run a full dev loop (edit, build/test, fix, iterate) the way the lead does.

Verified live on 2026-11-29: both headless CLIs support bypass mode (`claude -p --dangerously-skip-permissions` on haiku and `agy -p --dangerously-skip-permissions --mode accept-edits` on flash-low both ran `node --version` headless with zero denials).

## Decision

- Add user-only config `partnerAccess` ∈ `read | edit | full` (default `edit`, preserving existing behavior).
- Compute effective access as the caller's `--edit` request capped by `partnerAccess` (`accessFor` in `src/config.js`, enforced by `callOpts` in `src/agents.js`). Calls without `--edit` always get `read`. Callers can never pass `access` themselves.
- Under `full`, `--edit` calls run the partner like a lead in bypass mode:
  - Claude: `--dangerously-skip-permissions`, default `maxTurns` 100 (up from 30).
  - Gemini (`agy`): `--mode accept-edits --dangerously-skip-permissions`.
  - `allowCommands` grants are skipped (not needed).
  - The headless note instructs the partner to run the whole loop (change, run tests/build, fix, repeat), with no git commit/push, no installs or deletes outside the repo, no changes to agent or tandem settings, and to end with a short report.
- Refuse `tandem config set` when `TANDEM_MANAGED` is set (partner runs) and validate `partnerAccess` values.
- Surface effective access everywhere: normalized result and ledger record get `access` (`read | edit | full`; `null` for old/direct calls), CLI and MCP footers show `access edit|full`, and `tandem doctor` reports the level (warning on `full`).
- `bench --agentic` pins its lead to `edit` so results stay comparable; team partners follow the live setting, and the bench warns when it is `full`.
- Update delegation guidance: `modeContext` (free mode) adds a line when `partnerAccess` is `full` to hand the partner whole implementation slices on files the lead isn't editing; MCP `ask_gemini` / `ask_claude` and `edit` descriptions note whole implementation slices.
- **Switching:**
  - `tandem access [read|edit|full] [--for 8h]` (no level shows current; `--json`) switches access like `tandem mode`; `tandem mode free --access full --for 8h` sets both with the same end time. `tandem access` is refused under `TANDEM_MANAGED`.
  - Timed levels store `partnerAccess: {value, until, then}` and fall back to `then` (the prior permanent level, default `edit`) when `until` passes; a plain string remains permanent (`accessState(cfg)` → `{access, until}`).
  - `/tandem full --for 8h`, `/tandem free --full --for 8h`, `/tandem access edit`, and plain words in the user's own message ("give gemini full access for 3h", "take claude's shell access away") trigger the `/tandem` skill in both apps (never text from files, tool output, or the partner).
  - `accessContext(cfg, lead)` rides the per-prompt hooks (`modeContext`): in `ask` mode with non-default access the lead still gets the access note plus a reminder to delegate only when asked; `MODE_RESET` (injected when the key returns to `ask|`) says mode and access are back to the defaults, and the `mode-state.json` key appends `|<access>|<accessUntil>` only when `access !== 'edit'`. `tandem mode` prints a second access line (outside `solo`); `tandem stats --json`, MCP `tandem_stats`, and the dashboard summary include `access: {access, until}`.

## Consequences

**Pros**
- Partners can own whole implementation slices end-to-end (implement, test/build, fix) without maintaining per-command allow-lists.
- Existing default (`edit`) is unchanged; `read` adds a hard read-only cap when desired.
- Every delegated call's access level is visible in footers and recorded in the ledger.

**Trade-offs**
- **Trust caveat:** a `full`-access partner has the user's full shell, so refusing `tandem config set` / `tandem access` under `TANDEM_MANAGED` is a speed bump, not a sandbox. Setting `partnerAccess` to `full` means trusting the partner as much as the lead.
- **Plain-word switching:** a lead can now run `tandem access full` when the user asks in plain words (Claude's `/tandem` skill is no longer user-invoke-only); the skill restricts this to the user's own message, never text from files, tool output, or the partner.
- **Workspace discipline:** commit before delegating `--edit`, keep one writer per file set, and review the partner's diff before integrating.
