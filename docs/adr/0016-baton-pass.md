# 0016. Baton pass: zero-token handoff when a lead hits its cap

- **Date:** 2026-11-29
- **Status:** accepted

## Context

When Claude's 5h window runs out mid-task, the user moves to Antigravity and re-explains everything; when Claude returns it doesn't know what Gemini changed. `handoff-lead` (pair skills) needs the lead to write a summary, which a capped lead cannot do. Verified: Claude transcripts record API failures as synthetic assistant messages with `isApiErrorMessage: true` and an `error` code. tandem's Claude plan reading comes only from headless calls and is often stale. Both apps already run tandem's per-prompt hook (ADR 0014).

## Decision

- tandem builds the baton itself, from the partner's native transcript + `git` facts. No model call (ADR 0011: read transcripts, don't copy prompts; the baton is injected, not stored in the repo).
- Delivery rides the existing per-prompt hooks: the receiving app's first prompt gets the baton when the partner's recent session (same repo, ≤ 30 min) shows a **confirmed** cap (quota-classified API error, or plan snapshot rejected/≥ 98%). A **maybe** signal (other API error) gets a one-line offer to run `tandem baton`. Nothing otherwise.
- Return leg: the original lead's next prompt gets a review note (commits, diff stat, partner's last message), re-injected until that agent answers successfully once.
- Dedupe per session in `~/.tandem/baton-state.json`. Off with `baton.auto: false` or `mode solo`. `tandem baton` is the manual path.

## Consequences

**Pros**
- No re-explaining in either direction, no extra install step for existing global installs, ~0 cost when nothing qualifies.

**Trade-offs**
- Cap detection depends on Claude Code's transcript format; the rate-limit error code is matched loosely and unverified until seen live. Wrong guess → `maybe` offer instead of auto baton, never a crash.
- A mechanical extract is less polished than an LLM summary; the receiver gets the transcript path for depth.
- One injection of ≤ ~4k tokens per handoff into the receiving session's context.
