import path from 'node:path';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { which, run, isShim } from './proc.js';
import { resolveGeminiModel, resolveClaudeModel, accessFor } from './config.js';
import { parseClaudeRateLimit } from './usage.js';

const home = os.homedir();

export function findAgy(cfg = {}) {
  return process.env.TANDEM_AGY || cfg.paths?.agy || which('agy', [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
    path.join(home, '.local', 'bin', 'agy'),
    path.join(home, '.agy', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ]);
}

export function findClaude(cfg = {}) {
  return process.env.TANDEM_CLAUDE || cfg.paths?.claude || which('claude', [
    path.join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude'),
    path.join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ]);
}

// Set on every agent tandem spawns; both Stop hooks skip these sessions (already in the ledger).
export const MANAGED_ENV = { TANDEM_MANAGED: '1' };

/** Where each agent keeps the transcript of a session (read by `tandem show`). */
export function transcriptPathFor(agent, sessionId, cwd = process.cwd()) {
  if (!sessionId) return null;
  if (agent === 'claude') {
    // Claude Code: ~/.claude/projects/<cwd with every non-alphanumeric char → "-">/<session>.jsonl
    return path.join(home, '.claude', 'projects', path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  }
  return path.join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
}

// Windows caps a command line at 32767 chars; leave headroom for the other args.
const MAX_ARGV_PROMPT = 24_000;

export function classifyFailure(text) {
  const t = text.toLowerCase();
  if (/quota|resource_exhausted|rate.?limit|\b429\b|usage limit|limit reached/.test(t)) return 'quota';
  if (/authenticat|not logged in|login|oauth|credential/.test(t)) return 'auth';
  return 'error';
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Last JSON object in stdout (tools sometimes print extra lines). Non-objects don't count. */
export function lastJsonLine(stdout) {
  const s = stdout.trim();
  if (!s) return null;
  try { const v = JSON.parse(s); if (isObject(v)) return v; } catch { /* fall through */ }
  const lines = s.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const v = JSON.parse(lines[i]); if (isObject(v)) return v; } catch { /* keep looking */ }
  }
  return null;
}

/** From agy stream-json output, the envelope inside the last {"event":"result"} line. */
export function streamResult(stdout) {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"result"')) continue;
    try {
      const ev = JSON.parse(lines[i]);
      if (ev.event === 'result' && ev.result) return ev.result;
    } catch { /* keep looking */ }
  }
  return null;
}

function result(agent, model, fields) {
  return {
    agent, model, ok: false, status: 'error', text: '', sessionId: null,
    usage: { input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, durationMs: 0, turns: 0, denied: [], error: null, stderr: '', plan: null,
    ...fields,
  };
}

// A single denied action makes headless agy end its turn with an empty answer (seen 3× while
// building v0.2). Say so up front, and retry once in the same conversation if it still happens.
export const headlessNote = (access, allow = []) => {
  if (access === 'full') {
    return '[tandem] Headless run with full access: you can edit files and run any shell command, like the lead. ' +
      'Do the whole loop: make the change, run the relevant tests or build, fix failures, and repeat until they pass. ' +
      'Stay inside the task: no git commit or push, no installs or deletes outside this repo, no changes to agent or tandem settings, unless the task says so. ' +
      'End with a short report: files changed, commands run and their results. Never end your turn with an empty answer.\n\n';
  }
  const edit = access === true || access === 'edit';
  // Commands granted for this call (e.g. command(node --test)) must be advertised, or agy never tries them.
  const extra = allow.map((r) => /^command\((.+)\)$/.exec(r)?.[1]).filter(Boolean);
  const also = extra.length ? `; also allowed for this run: ${extra.map((x) => `\`${x}\``).join(', ')}, run from the current directory as a single command with no pipes, \`&&\` or \`cd\`` : '';
  return `[tandem] Headless run: shell commands are unavailable (except read-only git: status, diff, log, show, blame, ls-files${also}). ${edit ? 'Use your file read/edit tools.' : 'This run is read-only: use file read/search tools; edits will be denied.'} If an action is denied, continue without it; never end your turn with an empty answer.\n\n`;
};

/**
 * agy's --settings replaces the user's permissions instead of adding to them, so per-call grants
 * must carry the user's own allow/deny rules along (else e.g. their read-only git rules vanish).
 */
export function mergeGeminiPermissions(allow, user = {}) {
  const p = user.permissions || {};
  const out = { allow: [...new Set([...(p.allow || []), ...allow])] };
  if (p.ask?.length) out.ask = p.ask; // agy precedence is deny > ask > allow; dropping it would widen access
  if (p.deny?.length) out.deny = p.deny;
  return { permissions: out };
}

function readAgySettings() {
  try { return JSON.parse(readFileSync(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')); } catch { return {}; }
}

const sumUsage = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, (a[k] || 0) + (b[k] || 0)]));

/** Gemini via Antigravity CLI headless mode. No --mode = edits and shell commands soft-denied. */
export async function askGemini(opts, cfg) {
  const note = headlessNote(accessOf(opts), opts.allow);
  const first = await askGeminiOnce({ ...opts, prompt: note + opts.prompt }, cfg);
  if (first.status !== 'denied' || first.text || !first.sessionId || opts.noRetry) return first;
  const retry = await askGeminiOnce({
    ...opts,
    conversation: first.sessionId,
    prompt: `Your previous attempt was blocked (denied: ${first.denied.join(', ') || 'an action'}). ${note}Continue the same task and give your final answer.`,
  }, cfg);
  return {
    ...retry,
    sessionId: retry.sessionId || first.sessionId, // keep the transcript reference if the retry produced no JSON
    usage: sumUsage(first.usage, retry.usage),
    durationMs: first.durationMs + retry.durationMs,
    turns: first.turns + retry.turns,
    denied: [...new Set([...first.denied, ...retry.denied])],
    retried: true,
  };
}

async function askGeminiOnce(opts, cfg) {
  const { prompt, edit = false, effort, conversation, cwd = process.cwd() } = opts;
  const model = resolveGeminiModel(opts.model || cfg.defaults.geminiModel);
  const timeoutMs = opts.timeoutMs || cfg.timeouts.geminiMs;
  const bin = findAgy(cfg);
  if (!bin) {
    return result('gemini', model, {
      status: 'missing',
      error: 'agy not found. Install Antigravity CLI (https://antigravity.google/docs/install), run `agy` once to sign in.',
    });
  }

  // Long prompts exceed the OS command-line limit; send them as one NDJSON event on stdin instead.
  // (A temp file doesn't work: agy denies reads outside the workspace in headless mode.)
  const stream = prompt.length > MAX_ARGV_PROMPT || isShim(bin);
  const args = stream
    ? ['--input-format', 'stream-json', '--output-format', 'stream-json']
    : ['-p', prompt, '--output-format', 'json'];
  args.push('--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`);
  if (edit) args.push('--mode', 'accept-edits');
  if (accessOf(opts) === 'full') args.push('--dangerously-skip-permissions');
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (conversation) args.push('--conversation', conversation);
  // Per-call grants, never saved: extra readable dirs and permission rules (e.g. read_url(example.com)).
  for (const d of opts.addDirs || []) args.push('--add-dir', d);
  if (opts.allow?.length) args.push('--settings', JSON.stringify(mergeGeminiPermissions(opts.allow, readAgySettings())));

  const t0 = Date.now();
  const input = stream ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : undefined;
  const r = await run(bin, args, { cwd, input, timeoutMs: timeoutMs + 30_000, env: { ...MANAGED_ENV, TANDEM_CALLER: 'gemini' } });
  const durationMs = Date.now() - t0;
  const j = stream ? streamResult(r.stdout) : lastJsonLine(r.stdout);
  if (r.timedOut) return result('gemini', model, { status: 'timeout', durationMs, stderr: r.stderr, error: 'timed out' });
  if (!j) {
    return result('gemini', model, {
      status: classifyFailure(r.stderr + r.stdout), durationMs, stderr: r.stderr,
      error: (r.stderr || r.stdout || `agy exited ${r.code}`).trim().slice(0, 2000),
    });
  }
  const u = j.usage || {};
  const denied = (j.denied_actions || []).map((d) => d.action);
  const success = j.status === 'SUCCESS';
  let status = success ? 'ok' : classifyFailure(`${j.error || ''} ${r.stderr}`);
  if (success && !j.response && denied.length) status = 'denied';
  return result('gemini', model, {
    ok: status === 'ok',
    status,
    text: j.response || '',
    sessionId: j.conversation_id || null,
    usage: {
      input: u.input_tokens || 0,
      output: u.output_tokens || 0,
      thinking: u.thinking_tokens || 0,
      cacheRead: u.cache_read_tokens || 0,
      cacheWrite: 0,
      total: u.total_tokens || 0,
    },
    durationMs: Math.round((j.duration_seconds || 0) * 1000) || durationMs,
    turns: j.num_turns || 0,
    denied,
    error: success ? null : (j.error || j.status),
    stderr: r.stderr,
    access: accessOf(opts),
  });
}

/** Claude Code headless mode. Prompt goes via stdin so npm .cmd shims stay shell-safe. */
export async function askClaude(opts, cfg) {
  const access = accessOf(opts);
  // A full-access run does the implement → test → fix loop itself, which takes many more turns.
  const { prompt, edit = false, resume, maxTurns = access === 'full' ? 100 : 30, cwd = process.cwd() } = opts;
  const alias = opts.model || cfg.defaults.claudeModel;
  const model = resolveClaudeModel(alias);
  const timeoutMs = opts.timeoutMs || cfg.timeouts.claudeMs;
  const bin = findClaude(cfg);
  if (!bin) return result('claude', model, { status: 'missing', error: 'claude CLI not found (https://claude.com/claude-code)' });

  // Default permission mode in -p: reads allowed, edits/commands denied unless allow-listed.
  // stream-json (needs --verbose) carries the plan's rate_limit_event next to the usual result.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', alias, '--max-turns', String(maxTurns)];
  if (access === 'full') args.push('--dangerously-skip-permissions');
  else if (edit) args.push('--permission-mode', 'acceptEdits');
  if (resume) args.push('--resume', resume);
  if (opts.allow?.length) args.push('--allowedTools', opts.allow.join(','));
  if (opts.disallow?.length) args.push('--disallowedTools', opts.disallow.join(','));
  // Isolated MCP set (bench): only the given config file, or none at all with strictMcp alone.
  if (opts.strictMcp) args.push('--strict-mcp-config');
  if (opts.mcpConfig) args.push('--mcp-config', opts.mcpConfig);

  const t0 = Date.now();
  const r = await run(bin, args, { cwd, input: prompt, timeoutMs, env: { ...MANAGED_ENV, TANDEM_CALLER: 'claude' } });
  const durationMs = Date.now() - t0;
  const { final: j, plan } = claudeStream(r.stdout);
  if (r.timedOut) return result('claude', model, { status: 'timeout', durationMs, stderr: r.stderr, error: 'timed out', plan });
  if (!j || (r.code !== 0 && typeof j.is_error !== 'boolean')) {
    return result('claude', model, {
      status: plan?.status === 'rejected' ? 'quota' : classifyFailure(r.stderr + r.stdout), durationMs, stderr: r.stderr, plan,
      error: (r.stderr || r.stdout || `claude exited ${r.code}`).trim().slice(-2000),
    });
  }
  const u = j.usage || {};
  const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  const output = u.output_tokens || 0;
  const status = j.is_error ? classifyFailure(String(j.result || j.subtype || '')) : 'ok';
  return result('claude', model, {
    ok: status === 'ok',
    status,
    text: j.is_error ? '' : (j.result || ''),
    sessionId: j.session_id || null,
    usage: {
      input, output, thinking: 0,
      cacheRead: u.cache_read_input_tokens || 0,
      cacheWrite: u.cache_creation_input_tokens || 0,
      total: input + output,
    },
    costUsd: j.total_cost_usd || 0,
    durationMs: j.duration_ms || durationMs,
    turns: j.num_turns || 0,
    denied: (j.permission_denials || []).map((d) => d.tool_name || 'tool'),
    error: j.is_error ? String(j.result || j.subtype) : null,
    stderr: r.stderr,
    plan,
    access,
  });
}

/** Claude stream-json → final result object (type "result") and latest plan snapshot. */
export function claudeStream(stdout) {
  let final = null;
  let plan = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'result') final = ev;
    else if (ev.type === 'rate_limit_event') plan = parseClaudeRateLimit(ev) || plan;
  }
  // Older CLIs / plain json output: the whole stdout is the result object.
  return { final: final || lastJsonLine(stdout), plan };
}

// Interpreters, shells and package runners: as a bare prefix they would allow any command.
const BARE_RUNNERS = new Set(['bash', 'sh', 'zsh', 'fish', 'cmd', 'powershell', 'pwsh', 'node', 'deno', 'bun', 'python', 'python3', 'py',
  'ruby', 'perl', 'php', 'npm', 'npx', 'pnpm', 'yarn', 'uv', 'pip', 'cargo', 'go', 'dotnet', 'java', 'env', 'sudo', 'git']);
// Never valid as a prefix, whatever follows: a shell, or a flag that runs inline code.
const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'env', 'sudo', 'start']);
const EVAL_FLAGS = new Set(['-c', '-e', '--eval', '-p', '--print', '-r', '--require', '--import', '-command', '-encodedcommand', '/c', '/k', 'exec', 'dlx']);

/**
 * Verify commands the USER granted in config `allowCommands` (array, or a string split on ; or ,).
 * Never taken from callers (an agent must not widen its partner's rights). Unsafe entries are dropped.
 */
export function commandPrefixes(cfg) {
  const v = cfg?.allowCommands;
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[;,]/) : [];
  // `,` is rejected too: Claude's --allowedTools is comma-joined, so a comma would inject another rule.
  return [...new Set(list.map((x) => String(x).trim().replace(/\s+/g, ' ')).filter((x) => {
    if (!x || /[;,&|`$<>(){}*\n\r"']/.test(x) || /^regex:/i.test(x)) return false;
    const tokens = x.split(' ');
    const exe = exeName(tokens[0]);
    if (tokens.length === 1 && BARE_RUNNERS.has(exe)) return false;
    if (SHELLS.has(exe)) return false;
    return !tokens.some((t) => EVAL_FLAGS.has(t.split('=')[0].toLowerCase()));
  }))];
}

/** `C:\x\Node.EXE` / `/bin/bash` → `node` / `bash`, so paths and extensions can't dodge the lists. */
function exeName(t) {
  return t.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '');
}

/** Permission rules for granted commands. Edit calls only: running tests runs code the agent may have written. */
export function commandGrants(agent, cfg, edit) {
  if (!edit) return [];
  const p = commandPrefixes(cfg);
  return agent === 'claude' ? p.flatMap((x) => [`Bash(${x}:*)`, `PowerShell(${x}:*)`]) : p.map((x) => `command(${x})`);
}

/** Hint when a run had shell commands denied (Claude: Bash/PowerShell, agy: command). */
export function shellDeniedHint(denied = [], cfg) {
  if (!denied.some((d) => /^(Bash|PowerShell|command)$/.test(d))) return '';
  const granted = commandPrefixes(cfg);
  const full = 'or tandem access full [--for 8h] for lead-level access';
  return granted.length
    ? `shell denied outside allowCommands (${granted.join('; ')}); granted on --edit calls only (${full})`
    : `shell denied: to let headless agents run tests on --edit calls, the user can run tandem config set allowCommands "npm test;node --test" (${full})`;
}

/** Access of a direct askGemini/askClaude call: explicit opts.access, else from opts.edit. */
const accessOf = (opts) => (['read', 'edit', 'full'].includes(opts.access) ? opts.access : opts.edit ? 'edit' : 'read');

/**
 * Options for a delegated call. Access = the caller's edit request capped by the USER's
 * partnerAccess (ADR 0017); a caller can never pass access itself.
 */
export function callOpts(agent, opts, cfg) {
  const access = accessFor(cfg, opts.edit);
  const out = { ...opts, access, edit: access !== 'read' };
  const grants = access === 'edit' ? commandGrants(agent, cfg, true) : [];
  if (grants.length) out.allow = [...new Set([...(opts.allow || []), ...grants])];
  return out;
}

export function ask(agent, opts, cfg) {
  opts = callOpts(agent, opts, cfg);
  if (agent === 'gemini') return askGemini(opts, cfg);
  if (agent === 'claude') return askClaude(opts, cfg);
  throw new Error(`Unknown agent "${agent}" (use gemini or claude)`);
}
