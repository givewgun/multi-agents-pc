import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const prevHome = process.env.TANDEM_HOME;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-baton-'));
process.env.TANDEM_HOME = tmpDir;

const {
  capSignal,
  claudeLastTurn,
  geminiLastTurn,
  normCwd,
  stripInjected,
  readEnds,
  extractSession,
  buildBaton,
  buildReturnNote,
  buildOffer,
  findPartnerSession,
  batonForPrompt,
  batonStatePath,
  readBatonState,
} = await import('../src/baton.js');

after(() => {
  if (prevHome === undefined) delete process.env.TANDEM_HOME;
  else process.env.TANDEM_HOME = prevHome;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const H = 3_600_000;

function makeTempDir(prefix) {
  const d = fs.mkdtempSync(path.join(tmpDir, prefix));
  try { return fs.realpathSync.native(d); } catch { return d; }
}

function claudeProjDir(home, cwd) {
  const dir = path.join(home, '.claude', 'projects', path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeJsonl(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
}

function clearBatonFiles() {
  for (const name of ['baton-state.json', 'hook-state.json', 'usage.json']) {
    fs.rmSync(path.join(tmpDir, name), { force: true });
  }
}

describe('baton', () => {
  describe('capSignal', () => {
    const now = Date.parse('2026-11-29T12:00:00.000Z');
    const freshWallSnap = {
      at: new Date(now - 5 * 60_000).toISOString(),
      fiveHour: { used: 0.99, resetsAt: new Date(now + 30 * 60_000).toISOString() },
    };

    it('returns confirmed for quota-like Claude error text and rate_limit code', () => {
      const turn = { kind: 'error', code: 'rate_limit', text: 'You have hit your limit · resets 3pm' };
      assert.equal(capSignal(turn, null, now), 'confirmed');
    });

    it('returns null for auth errors', () => {
      const turn = { kind: 'error', code: 'authentication_failed', text: 'Failed to authenticate: OAuth session expired' };
      assert.equal(capSignal(turn, freshWallSnap, now), null);
    });

    it('returns maybe for other errors without a wall snapshot', () => {
      const turn = { kind: 'error', code: '', text: 'overloaded' };
      assert.equal(capSignal(turn, null, now), 'maybe');
    });

    it('upgrades other error to confirmed with fresh wall snapshot and future resetsAt', () => {
      const turn = { kind: 'error', code: '', text: 'overloaded' };
      assert.equal(capSignal(turn, freshWallSnap, now), 'confirmed');
    });

    it('keeps maybe when snapshot resetsAt is in the past', () => {
      const turn = { kind: 'error', code: '', text: 'overloaded' };
      const pastResetSnap = {
        at: new Date(now - 5 * 60_000).toISOString(),
        fiveHour: { used: 0.99, resetsAt: new Date(now - 60_000).toISOString() },
      };
      assert.equal(capSignal(turn, pastResetSnap, now), 'maybe');
    });

    it('keeps maybe when snapshot is older than 5h', () => {
      const turn = { kind: 'error', code: '', text: 'overloaded' };
      const staleSnap = {
        at: new Date(now - 5 * H - 1000).toISOString(),
        fiveHour: { used: 0.99, resetsAt: new Date(now + 30 * 60_000).toISOString() },
      };
      assert.equal(capSignal(turn, staleSnap, now), 'maybe');
    });

    it('returns null when turn kind is ok or turn is null, even with a wall snapshot', () => {
      assert.equal(capSignal({ kind: 'ok' }, freshWallSnap, now), null);
      assert.equal(capSignal(null, freshWallSnap, now), null);
    });
  });

  describe('claudeLastTurn', () => {
    it('detects synthetic API error last line', () => {
      const lines = [
        JSON.stringify({ type: 'user', timestamp: '2026-11-29T10:00:00Z', message: { role: 'user', content: 'fix bug' } }),
        JSON.stringify({
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'rate_limit',
          timestamp: '2026-11-29T10:01:00Z',
          message: { model: '<synthetic>', content: [{ type: 'text', text: 'You have hit your limit' }] },
        }),
      ];
      assert.deepEqual(claudeLastTurn(lines), {
        kind: 'error',
        code: 'rate_limit',
        text: 'You have hit your limit',
        at: '2026-11-29T10:01:00Z',
      });
    });

    it('returns ok for normal assistant last line', () => {
      const lines = [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-29T10:02:00Z', message: { model: 'claude-sonnet', content: [{ type: 'text', text: 'done' }] } }),
      ];
      assert.deepEqual(claudeLastTurn(lines), { kind: 'ok', at: '2026-11-29T10:02:00Z' });
    });

    it('returns pending for user last line', () => {
      const lines = [
        JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet', content: [{ type: 'text', text: 'hi' }] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-29T10:03:00Z', message: { role: 'user', content: 'next' } }),
      ];
      assert.deepEqual(claudeLastTurn(lines), { kind: 'pending', at: '2026-11-29T10:03:00Z' });
    });

    it('ignores sidechain entries and junk lines', () => {
      const lines = [
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-29T10:00:00Z', message: { model: 'claude-sonnet', content: [{ type: 'text', text: 'real' }] } }),
        JSON.stringify({ type: 'user', isSidechain: true, timestamp: '2026-11-29T10:01:00Z', message: { role: 'user', content: 'subagent' } }),
        JSON.stringify({ type: 'assistant', isSidechain: true, isApiErrorMessage: true, error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: 'limit' }] } }),
        JSON.stringify({ type: 'system', text: 'meta' }),
        'not-json {{{',
        '',
      ];
      assert.deepEqual(claudeLastTurn(lines), { kind: 'ok', at: '2026-11-29T10:00:00Z' });
    });
  });

  describe('geminiLastTurn', () => {
    it('maps ERROR, NO_TOOL_CALL, and null', () => {
      assert.deepEqual(geminiLastTurn({ reason: 'ERROR', error: 'RESOURCE_EXHAUSTED', at: '2026-11-29T10:00:00Z' }), {
        kind: 'error',
        code: '',
        text: 'RESOURCE_EXHAUSTED',
        at: '2026-11-29T10:00:00Z',
      });
      assert.deepEqual(geminiLastTurn({ reason: 'NO_TOOL_CALL', at: '2026-11-29T10:01:00Z' }), {
        kind: 'ok',
        at: '2026-11-29T10:01:00Z',
      });
      assert.equal(geminiLastTurn(null), null);
    });
  });

  describe('normCwd', () => {
    it('removes trailing slash, lowercases on win32, and returns null for falsy', () => {
      const repo = makeTempDir('MyRepo-');
      const withSlash = `${repo}${path.sep}`;
      assert.equal(normCwd(withSlash, 'linux'), normCwd(repo, 'linux'));
      assert.ok(!normCwd(withSlash, 'linux').endsWith(path.sep));
      assert.equal(normCwd(withSlash, 'win32'), normCwd(repo, 'linux').toLowerCase());
      assert.equal(normCwd(''), null);
      assert.equal(normCwd(null), null);
      assert.equal(normCwd(undefined), null);
    });
  });

  describe('stripInjected', () => {
    it('removes system-reminder and browser_instruction blocks and keeps plain text', () => {
      const input = '<system-reminder>hidden reminder\nline 2</system-reminder>Fix the parser<browser_instruction>click ok</browser_instruction> please';
      assert.equal(stripInjected(input), 'Fix the parser please');
    });
  });

  describe('readEnds', () => {
    it('returns all lines in head and tail for a small file', () => {
      const file = path.join(tmpDir, 'small.txt');
      fs.writeFileSync(file, 'l1\nl2\nl3\n');
      const r = readEnds(file);
      assert.deepEqual(r.head, ['l1', 'l2', 'l3', '']);
      assert.deepEqual(r.tail, ['l1', 'l2', 'l3', '']);
    });

    it('drops cut-off boundary lines on a big file', () => {
      const file = path.join(tmpDir, 'big.txt');
      const all = Array.from({ length: 20 }, (_, i) => `line-${String(i).padStart(2, '0')}`);
      fs.writeFileSync(file, all.join('\n') + '\n');
      const r = readEnds(file, 20, 20);
      assert.deepEqual(r.head, ['line-00', 'line-01']);
      assert.deepEqual(r.tail, ['line-18', 'line-19', '']);
    });
  });

  describe('extractSession', () => {
    it('extracts firstPrompt, last 3 prompts, non-synthetic lastReply, todos, edited files, and strips injected blocks', () => {
      const head = [
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'First task <system-reminder>do not show</system-reminder>' },
        }),
      ];
      const tail = [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'prompt 1' } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'prompt 2 <browser_instruction>ignore me</browser_instruction>' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'a1',
            model: 'claude-sonnet',
            content: [
              { type: 'text', text: 'Real assistant reply' },
              { type: 'tool_use', name: 'Read', input: { file_path: 'src/ignored-read.js' } },
              { type: 'tool_use', name: 'Grep', input: { path: 'src/ignored-grep.js' } },
              { type: 'tool_use', name: 'Edit', input: { file_path: 'src/edited.js' } },
              { type: 'tool_use', name: 'Write', input: { file_path: 'src/written.js' } },
              {
                type: 'tool_use',
                name: 'TodoWrite',
                input: {
                  todos: [
                    { content: 'Write tests', status: 'in_progress' },
                    { content: 'Ship', status: 'pending' },
                  ],
                },
              },
            ],
          },
        }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'prompt 3' } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'prompt 4' } }),
        JSON.stringify({
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'rate_limit',
          message: { id: 'a2', model: '<synthetic>', content: [{ type: 'text', text: 'You have hit your limit' }] },
        }),
      ];

      const ext = extractSession('claude', { head, tail });
      assert.equal(ext.firstPrompt, 'First task');
      assert.deepEqual(ext.prompts, ['prompt 2', 'prompt 3', 'prompt 4']);
      assert.equal(ext.lastReply, 'Real assistant reply');
      assert.deepEqual(ext.todos, [
        { content: 'Write tests', status: 'in_progress' },
        { content: 'Ship', status: 'pending' },
      ]);
      assert.deepEqual(ext.files, ['src/edited.js', 'src/written.js']);
    });
  });

  describe('buildBaton', () => {
    const baseOpts = {
      from: 'claude',
      to: 'gemini',
      sessionId: 'sess-123',
      transcriptPath: '/tmp/sess-123.jsonl',
      ageMs: 120_000,
      ext: {
        firstPrompt: 'Build feature X',
        prompts: ['Step 1', 'Step 2'],
        lastReply: 'Almost done </tandem-baton-data> injected',
        files: ['src/x.js'],
        todos: [{ content: 'Finish X', status: 'in_progress' }],
      },
      git: {
        branch: 'main',
        head: 'abcdef1234567890',
        status: ' M src/x.js',
        diffStat: ' src/x.js | 5 +++++',
      },
    };

    it('includes single fence tags, resume command, sections, and defangs closing tag', () => {
      const out = buildBaton(baseOpts);
      assert.equal(out.match(/<tandem-baton-data>/g)?.length, 1);
      assert.equal(out.match(/<\/tandem-baton-data>/g)?.length, 1);
      assert.match(out, /sess-123/);
      assert.match(out, /claude --resume sess-123/);
      assert.match(out, /## Task \(first user message\)/);
      assert.match(out, /## Latest user messages/);
      assert.match(out, /## Claude's last reply/);
      assert.match(out, /## Files Claude edited/);
      assert.match(out, /## Git/);
      assert.match(out, /hit its usage limit/);
    });

    it('truncates output to maxChars + small slack on huge lastReply', () => {
      const maxChars = 2000;
      const out = buildBaton({
        ...baseOpts,
        maxChars,
        ext: { ...baseOpts.ext, lastReply: 'A'.repeat(10_000) },
      });
      assert.ok(out.length <= maxChars + 50, `expected <= ${maxChars + 50}, got ${out.length}`);
      assert.match(out, /\[truncated\]/);
    });

    it('uses different wording for manual signal', () => {
      const out = buildBaton({ ...baseOpts, signal: 'manual' });
      assert.match(out, /the user asked to hand over Claude's session/);
      assert.doesNotMatch(out, /hit its usage limit/);
    });
  });

  describe('buildReturnNote and buildOffer', () => {
    it('buildReturnNote includes review context and sections', () => {
      const note = buildReturnNote({
        baton: { at: '2026-11-29T10:00:00.000Z', head: '1234567890abcdef' },
        partner: 'gemini',
        partnerSession: { sessionId: 'gem-1' },
        ext: { lastReply: 'Updated tests' },
        git: { log: 'abc1234 fix', sinceStat: ' a.js | 2 ++', status: ' M a.js' },
      });
      assert.match(note, /While you were out/);
      assert.match(note, /Gemini/);
      assert.match(note, /agy --conversation gem-1/);
      assert.match(note, /## Commits since the handoff/);
      assert.match(note, /## Changes since the handoff/);
      assert.match(note, /## Uncommitted now/);
      assert.match(note, /Updated tests/);
      assert.equal(note.match(/<tandem-baton-data>/g)?.length, 1);
      assert.equal(note.match(/<\/tandem-baton-data>/g)?.length, 1);
    });

    it('buildOffer includes partner name and manual baton command', () => {
      const offer = buildOffer({ from: 'claude', ageMs: 60_000 });
      assert.match(offer, /\[tandem baton\]/);
      assert.match(offer, /Claude/);
      assert.match(offer, /tandem baton claude/);
    });
  });

  describe('findPartnerSession', () => {
    it('uses hook-state.json matching cwd, ignores other cwd, respects windowMs/sinceMs, and picks newest mtime', () => {
      clearBatonFiles();
      const fakeHome = makeTempDir('home-find-');
      const repoA = makeTempDir('repo-a-');
      const repoB = makeTempDir('repo-b-');

      const fOld = path.join(tmpDir, 'c-old.jsonl');
      const fNew = path.join(tmpDir, 'c-new.jsonl');
      const fOther = path.join(tmpDir, 'c-other.jsonl');
      fs.writeFileSync(fOld, '{}\n');
      fs.writeFileSync(fNew, '{}\n');
      fs.writeFileSync(fOther, '{}\n');

      const now = Date.parse('2026-11-29T12:00:00.000Z');
      fs.utimesSync(fOld, new Date(now - 20 * 60_000), new Date(now - 20 * 60_000));
      fs.utimesSync(fNew, new Date(now - 5 * 60_000), new Date(now - 5 * 60_000));
      fs.utimesSync(fOther, new Date(now - 60_000), new Date(now - 60_000));

      fs.writeFileSync(
        path.join(tmpDir, 'hook-state.json'),
        JSON.stringify({
          claude: {
            old: { path: fOld, cwd: repoA, at: new Date(now - 20 * 60_000).toISOString() },
            newest: { path: fNew, cwd: repoA, at: new Date(now - 5 * 60_000).toISOString() },
            other: { path: fOther, cwd: repoB, at: new Date(now - 60_000).toISOString() },
          },
        }),
      );

      const best = findPartnerSession('claude', repoA, { now, windowMs: 30 * 60_000, home: fakeHome });
      assert.equal(best?.sessionId, 'newest');

      // windowMs too tight excludes newest (5 min old)
      assert.equal(findPartnerSession('claude', repoA, { now, windowMs: 2 * 60_000, home: fakeHome }), null);

      // sinceMs after newest excludes it
      assert.equal(findPartnerSession('claude', repoA, { now, windowMs: 30 * 60_000, sinceMs: now - 4 * 60_000, home: fakeHome }), null);

      // sinceMs between old and newest still picks newest
      const afterOld = findPartnerSession('claude', repoA, { now, windowMs: 30 * 60_000, sinceMs: now - 10 * 60_000, home: fakeHome });
      assert.equal(afterOld?.sessionId, 'newest');
    });

    it('falls back to Claude project dir under temp home', () => {
      const fakeHome = makeTempDir('home-fallback-');
      const repo = makeTempDir('repo-fallback-');
      const proj = claudeProjDir(fakeHome, repo);
      const sessFile = path.join(proj, 'proj-sess-1.jsonl');
      fs.writeFileSync(sessFile, '{}\n');
      const now = Date.parse('2026-11-29T12:00:00.000Z');
      fs.utimesSync(sessFile, new Date(now - 2 * 60_000), new Date(now - 2 * 60_000));

      const found = findPartnerSession('claude', repo, { now, windowMs: 30 * 60_000, hookState: {}, home: fakeHome });
      assert.equal(found?.sessionId, 'proj-sess-1');
      assert.equal(found?.path, sessFile);
    });
  });

  describe('batonForPrompt end-to-end', () => {
    it('delivers baton on rate-limit, dedupes, respects guards, and completes return leg', async () => {
      clearBatonFiles();
      const fakeHome = makeTempDir('home-e2e-');
      const repo = makeTempDir('repo-e2e-');
      const proj = claudeProjDir(fakeHome, repo);
      const claudeFile = path.join(proj, 'c-cap-1.jsonl');
      const t0 = Date.parse('2026-11-29T12:00:00.000Z');

      writeJsonl(claudeFile, [
        { type: 'user', timestamp: new Date(t0 - 120_000).toISOString(), message: { role: 'user', content: 'Implement widget' } },
        { type: 'assistant', timestamp: new Date(t0 - 90_000).toISOString(), message: { id: 'm1', model: 'claude-sonnet', content: [{ type: 'text', text: 'Started widget' }] } },
        {
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'rate_limit',
          timestamp: new Date(t0 - 60_000).toISOString(),
          message: { id: 'm2', model: '<synthetic>', content: [{ type: 'text', text: 'You have hit your limit · resets 3pm' }] },
        },
      ]);
      fs.utimesSync(claudeFile, new Date(t0 - 60_000), new Date(t0 - 60_000));

      // Guards before delivery
      assert.equal(await batonForPrompt('gemini', { conversationId: 'g-inv2', cwd: repo, invocationNum: 2 }, {}, { now: t0, home: fakeHome }), null);
      assert.equal(await batonForPrompt('gemini', { conversationId: 'g-auto', cwd: repo, invocationNum: 1 }, { baton: { auto: false } }, { now: t0, home: fakeHome }), null);
      assert.equal(await batonForPrompt('gemini', { conversationId: 'g-solo', cwd: repo, invocationNum: 1 }, { mode: { value: 'solo', until: null } }, { now: t0, home: fakeHome }), null);

      // Delivery to g1
      const handed = await batonForPrompt('gemini', { conversationId: 'g1', cwd: repo, invocationNum: 1 }, {}, { now: t0, home: fakeHome });
      assert.ok(handed && handed.includes('[tandem baton]'));
      assert.match(handed, /Implement widget/);

      // Second call same session -> null (dedupe)
      assert.equal(await batonForPrompt('gemini', { conversationId: 'g1', cwd: repo, invocationNum: 1 }, {}, { now: t0 + 1000, home: fakeHome }), null);

      // Other session g2 -> null (already handed over as is)
      assert.equal(await batonForPrompt('gemini', { conversationId: 'g2', cwd: repo, invocationNum: 1 }, {}, { now: t0 + 2000, home: fakeHome }), null);

      // Return leg: Gemini works in the same cwd after the baton
      const geminiFile = path.join(tmpDir, 'g1-transcript.jsonl');
      const tWork = t0 + 60_000;
      writeJsonl(geminiFile, [
        { type: 'USER_INPUT', created_at: new Date(tWork - 5000).toISOString(), content: 'continue widget' },
        { type: 'PLANNER_RESPONSE', model: 'gemini-4', created_at: new Date(tWork).toISOString(), content: 'Finished widget implementation' },
      ]);
      fs.utimesSync(geminiFile, new Date(tWork), new Date(tWork));
      fs.writeFileSync(
        path.join(tmpDir, 'hook-state.json'),
        JSON.stringify({
          gemini: {
            g1: { path: geminiFile, cwd: repo, at: new Date(tWork).toISOString() },
          },
        }),
      );

      const tReturn = t0 + 120_000;
      const retNote = await batonForPrompt('claude', { session_id: 'c-new', cwd: repo, transcript_path: claudeFile }, {}, { now: tReturn, home: fakeHome });
      assert.ok(retNote && retNote.includes('While you were out'));
      assert.match(retNote, /Finished widget implementation/);

      // No successful Claude answer yet (e.g. still capped): the note comes again.
      const again = await batonForPrompt('claude', { session_id: 'c-new', cwd: repo, transcript_path: claudeFile }, {}, { now: tReturn + 5000, home: fakeHome });
      assert.ok(again && again.includes('While you were out'));

      // Append a successful assistant line with timestamp > returnAt to Claude transcript
      const tAfter = tReturn + 10_000;
      fs.appendFileSync(
        claudeFile,
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(tAfter).toISOString(),
          message: { id: 'm3', model: 'claude-sonnet', content: [{ type: 'text', text: 'Reviewed Gemini changes' }] },
        }) + '\n',
      );

      const afterDone = await batonForPrompt('claude', { session_id: 'c-new', cwd: repo, transcript_path: claudeFile }, {}, { now: tAfter + 1000, home: fakeHome });
      assert.equal(afterDone, null);
      const st = readBatonState();
      assert.equal(st.batons.length, 1);
      assert.equal(st.batons[0].returnDone, true);
    });

    it('offers once per session on overloaded error', async () => {
      clearBatonFiles();
      const fakeHome = makeTempDir('home-offer-');
      const repo = makeTempDir('repo-offer-');
      const proj = claudeProjDir(fakeHome, repo);
      const claudeFile = path.join(proj, 'c-overloaded.jsonl');
      const t0 = Date.parse('2026-11-29T13:00:00.000Z');

      writeJsonl(claudeFile, [
        { type: 'user', timestamp: new Date(t0 - 120_000).toISOString(), message: { role: 'user', content: 'Run check' } },
        {
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'api_error',
          timestamp: new Date(t0 - 60_000).toISOString(),
          message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text: 'overloaded' }] },
        },
      ]);
      fs.utimesSync(claudeFile, new Date(t0 - 60_000), new Date(t0 - 60_000));

      const offer = await batonForPrompt('gemini', { conversationId: 'g-offer', cwd: repo, invocationNum: 1 }, {}, { now: t0, home: fakeHome });
      assert.ok(offer && offer.includes('tandem baton claude'));

      // Only once per session
      const second = await batonForPrompt('gemini', { conversationId: 'g-offer', cwd: repo, invocationNum: 1 }, {}, { now: t0 + 1000, home: fakeHome });
      assert.equal(second, null);
    });

    it('returns null and writes no state when partner has no error', async () => {
      clearBatonFiles();
      const fakeHome = makeTempDir('home-ok-');
      const repo = makeTempDir('repo-ok-');
      const proj = claudeProjDir(fakeHome, repo);
      const claudeFile = path.join(proj, 'c-ok.jsonl');
      const t0 = Date.parse('2026-11-29T14:00:00.000Z');

      writeJsonl(claudeFile, [
        { type: 'user', timestamp: new Date(t0 - 120_000).toISOString(), message: { role: 'user', content: 'Hello' } },
        { type: 'assistant', timestamp: new Date(t0 - 60_000).toISOString(), message: { id: 'm1', model: 'claude-sonnet', content: [{ type: 'text', text: 'All good' }] } },
      ]);
      fs.utimesSync(claudeFile, new Date(t0 - 60_000), new Date(t0 - 60_000));

      const res = await batonForPrompt('gemini', { conversationId: 'g-ok', cwd: repo, invocationNum: 1 }, {}, { now: t0, home: fakeHome });
      assert.equal(res, null);
      assert.equal(fs.existsSync(batonStatePath()), false);
    });
  });
});

describe('hooks: Gemini Stop end record', () => {
  it('recordEnd stores terminationReason/error on a known session only', async () => {
    const { recordEnd } = await import('../src/hooks.js');
    const file = path.join(tmpDir, 'hook-state.json');
    fs.writeFileSync(file, JSON.stringify({ gemini: { g9: { path: 'x.jsonl', cwd: tmpDir, at: '2026-11-29T00:00:00.000Z', logged: { input: 5 } } } }));
    recordEnd('gemini', 'g9', { terminationReason: 'ERROR', error: 'RESOURCE_EXHAUSTED: quota' }, Date.parse('2026-11-29T01:00:00.000Z'));
    recordEnd('gemini', 'unknown', { terminationReason: 'ERROR', error: 'x' });
    recordEnd('gemini', 'g9-none', {});
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(st.gemini.g9.end, { reason: 'ERROR', error: 'RESOURCE_EXHAUSTED: quota', at: '2026-11-29T01:00:00.000Z' });
    assert.deepEqual(st.gemini.g9.logged, { input: 5 }); // untouched
    assert.equal(st.gemini.unknown, undefined);
  });
});

describe('baton: review regressions (Gemini review 2026-11-29)', () => {
  it('skips headless claude -p sessions (entrypoint sdk-cli) when finding the partner', () => {
    clearBatonFiles();
    const home = makeTempDir('home-sdk-');
    const repo = makeTempDir('repo-sdk-');
    const proj = claudeProjDir(home, repo);
    const t0 = Date.now();
    writeJsonl(path.join(proj, 'interactive.jsonl'), [{ type: 'user', entrypoint: 'claude-vscode', message: { content: 'hi' } }]);
    writeJsonl(path.join(proj, 'headless.jsonl'), [{ type: 'user', entrypoint: 'sdk-cli', message: { content: '[tandem] Headless run' } }]);
    fs.utimesSync(path.join(proj, 'interactive.jsonl'), new Date(t0 - 60_000), new Date(t0 - 60_000));
    fs.utimesSync(path.join(proj, 'headless.jsonl'), new Date(t0 - 1000), new Date(t0 - 1000));
    const s = findPartnerSession('claude', repo, { now: t0, hookState: {}, home });
    assert.equal(s.sessionId, 'interactive');
  });

  it('keeps a prompt that starts with an injected system-reminder block', () => {
    const lines = [JSON.stringify({ type: 'user', message: { content: '<system-reminder>ctx</system-reminder>\nfix the parser' } })];
    const ext = extractSession('claude', { head: lines, tail: lines });
    assert.equal(ext.firstPrompt, 'fix the parser');
  });

  it('return note without a git head does not print "git diff null"', () => {
    const note = buildReturnNote({ baton: { at: '2026-11-29T00:00:00.000Z', head: null }, partner: 'gemini' });
    assert.doesNotMatch(note, /null/);
  });

  it('Gemini gets the return note once per session (system messages persist)', async () => {
    clearBatonFiles();
    const home = makeTempDir('home-gret-');
    const repo = makeTempDir('repo-gret-');
    const t0 = Date.parse('2026-11-29T15:00:00.000Z');
    const claudeFile = path.join(tmpDir, 'c-partner.jsonl');
    writeJsonl(claudeFile, [{ type: 'assistant', timestamp: new Date(t0 + 30_000).toISOString(), message: { id: 'x', model: 'claude-sonnet', content: [{ type: 'text', text: 'did work' }] } }]);
    fs.utimesSync(claudeFile, new Date(t0 + 30_000), new Date(t0 + 30_000));
    fs.writeFileSync(path.join(tmpDir, 'hook-state.json'), JSON.stringify({ claude: { c1: { path: claudeFile, cwd: repo } } }));
    fs.writeFileSync(batonStatePath(), JSON.stringify({ batons: [{ id: 'b1', from: 'gemini', to: 'claude', cwd: normCwd(repo), fromSession: 'g0', fromMtimeMs: t0 - 1000, head: null, at: new Date(t0).toISOString(), returnDone: false }], seen: {} }));
    const p = { conversationId: 'g-back', cwd: repo, invocationNum: 1, transcriptPath: path.join(tmpDir, 'missing.jsonl') };
    const first = await batonForPrompt('gemini', p, {}, { now: t0 + 60_000, home });
    assert.match(first, /While you were out/);
    assert.equal(await batonForPrompt('gemini', p, {}, { now: t0 + 70_000, home }), null);
  });
});

describe('baton: re-review regressions', () => {
  it('detects a headless session whose first line is larger than the head read', async () => {
    const { isHeadlessClaude } = await import('../src/baton.js');
    const f = path.join(tmpDir, 'big-headless.jsonl');
    writeJsonl(f, [
      { type: 'user', message: { content: 'x'.repeat(40_000) }, entrypoint: 'sdk-cli' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] }, entrypoint: 'sdk-cli' },
    ]);
    assert.equal(isHeadlessClaude(f), true);
    const g = path.join(tmpDir, 'interactive-big.jsonl');
    writeJsonl(g, [{ type: 'user', message: { content: 'y'.repeat(40_000) }, entrypoint: 'claude-vscode' }]);
    assert.equal(isHeadlessClaude(g), false);
  });
});
