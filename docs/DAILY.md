# Daily use

One-time per machine: `npm i -g <repo>` → `tandem init --global` → restart Claude Code / Antigravity. Per project (optional): `tandem init`.

## In Claude Code (default place to work)

Just talk. Claude works alone until you ask; then it has the `ask_gemini` tool and `/gemini` skill everywhere.

| Say | What happens |
|---|---|
| "use gemini for the grunt work" | Claude plans and delegates reading/boilerplate/tests to Gemini, then reviews |
| "use tandem freely" | Claude splits the task and delegates whatever fits, by its own judgment, then verifies |
| "ask gemini to map this repo" | Gemini Neon reads, Claude gets a short summary (saves Claude context) |
| "get a second opinion from gemini" | Gemini critiques Claude's plan or diff |
| "what's the latest X? ask gemini" | Google-grounded answer, no Claude web tokens |

Session modes, shared by both apps (type `/tandem <mode>` in either, or `tandem mode <mode>` in a terminal; add `--for 3h` to expire):

| Mode | What happens |
|---|---|
| `ask` (default) | Each agent works alone until you ask |
| `free` | Every prompt counts as "use tandem freely": the lead delegates by judgment without you repeating it |
| `solo` | Every call between agents is blocked, both directions |

### Let the partner build, not just test

By default (`edit`) the partner can change files but only run the commands in `allowCommands`, so it mostly reads, reviews and writes tests. Raise it for a work session and it codes like the lead:

```
/tandem free --full --for 8h        # or say "use gemini freely, full access, for today"
```

Then just ask for features ("add retry to the MCP server, with tests"). The lead keeps the judgment-heavy part and hands the partner a whole slice with its own files: implement, run `npm test`, fix, repeat. The partner ends with a report (files changed, commands run, results). The lead reads the diff and re-runs the tests before telling you it's done. The footer shows `access full`.

| Access | Partner on an edit call | Set with |
|---|---|---|
| `read` | Reads only, even when asked to edit | `/tandem read` |
| `edit` (default) | Edits files, runs `allowCommands` only | `/tandem edit` |
| `full` | Any file, any command, no prompts, like the lead | `/tandem full --for 8h` |

- `--for` ends it and goes back to your previous level. `/tandem` shows mode and access.
- Commit before big handoffs, so anything the partner breaks is one `git checkout` away.
- `full` hands the partner your whole shell. Use it on repos you trust, and drop back with `/tandem edit`.

## In Antigravity (Gemini leads)

Same team, roles swapped. Say "work with claude", "ask claude", "/pair", "get claude's review", or "use tandem freely". Gemini uses the tandem plugin's `ask_claude` tool, which prompts you first because it uses Claude limits, and keeps those calls small. Best when the work is big, UI-heavy, or parallel.

## Follow-ups and memory (threads)

You don't manage threads; the lead does. Each delegated call starts a **fresh** partner session (cheap) unless the lead passes a `thread`, which the `/gemini` and `/pair` skills do for multi-step work (plan → critique → fix). A reused thread re-sends its whole history every call, and the footer shows the cost: `resumed: 122k input · 92% cached`.

| You want | Say |
|---|---|
| A quick one-off ask | Nothing special |
| Gemini to remember the last exchange | "same thread" or "continue with gemini" |
| A clean start on a heavy thread | "new thread" |

## Hit a usage limit? Switch apps

When Claude runs out mid-task, open Antigravity in the same repo and just type. Your first prompt there already carries a **baton**: the task, your latest messages, Claude's last reply, its todo list, the files it edited and the git state. Gemini says it picked up the task and carries on. Same the other way round when Gemini runs out.

When Claude's window resets, go back to Claude Code: its first prompt carries what Gemini did meanwhile (commits, changes, last reply) and a reminder to review it.

- Unclear failure (not obviously the limit)? You get a one-line offer instead: type `/tandem baton` to load it.
- Want it on purpose (healthy agent, different strengths)? `/tandem baton` anytime, or `tandem baton claude --out handoffs/inbox/x.md`.
- Building it costs no tokens; it adds ≤ ~4k tokens once to the receiving session. Off: `tandem config set baton.auto false` (or `/tandem solo`).

## See what they said to each other

`tandem show last`, `tandem show thread:<id>`, or the dashboard's **Conversations** tab. Every exchange is read from the agent's own transcript, with a "resume" command to reopen it. Your direct work with each agent is counted by Stop hooks, so **Who did the work** shows both sides.

## Pick models yourself

`tandem prefer gemini neon-high`, `tandem pin review claude:opus`, `tandem models`. Or just say it in chat: "ask gemini with neon-high".

## Terminal

```bash
tandem route "task"                    # who should do it (free)
tandem run "task" [--edit]             # route + do it, falls back if one side fails
tandem review --agent both             # before every commit that matters
tandem ask gemini "..." --model neon   # direct call
tandem log                             # what happened today
tandem dashboard --open                # savings, budget, flow
```

## Habits that pay off the most

1. **Never let an agent review its own important work.** Ask the *other* agent to critique non-trivial plans and diffs (`tandem review --agent claude`, `tandem review --agent both`, or `/pair`). Different model families catch different blind spots.
2. **Use the 2-strike rule for stuck bugs.** After two failed fix attempts by the lead, ask the partner for 3 alternative hypotheses instead of letting one agent dig deeper into a bad assumption.
3. **Skip delegation on tiny, tightly-coupled edits.** Handoffs cost context and latency; if the lead already holds the mental model, let it finish the edit itself (`tandem route --lead <you>` marks these `self: true`).
4. **Give Claude fewer, bigger jobs.** Each headless Claude call carries ~70k tokens of overhead (bench). Batch questions and send diffs or concise summaries.
5. **Commit before `--edit`.** Makes the partner's changes one `git diff` away. Doubly so at `full` access.
6. **Check `tandem usage` and `tandem stats` periodically.** Keep headroom for your own interactive sessions (Claude's default tandem cap is 80%), and notice if you're burning Claude on mechanical typing.
7. **Not sure the routing fits your work?** Add a task to `src/bench/tasks.js`, run `tandem bench`, and tune the rule (ADR 0005).
