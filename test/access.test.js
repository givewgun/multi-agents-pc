import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessFor, accessState, modeContext } from '../src/config.js';
import { modeInjection, MODE_RESET } from '../src/hooks.js';
import { callOpts, headlessNote, shellDeniedHint } from '../src/agents.js';
import { makeRecord } from '../src/ledger.js';
import { DEFAULT_CONFIG } from '../src/config.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tandem.js');

describe('partnerAccess (ADR 0017)', () => {
  it('accessFor: no edit request is always read; edit requests are capped by the user setting', () => {
    for (const cap of ['read', 'edit', 'full', undefined, 'bogus']) assert.equal(accessFor({ partnerAccess: cap }, false), 'read');
    assert.equal(accessFor({ partnerAccess: 'read' }, true), 'read');
    assert.equal(accessFor({ partnerAccess: 'edit' }, true), 'edit');
    assert.equal(accessFor({ partnerAccess: 'full' }, true), 'full');
    assert.equal(accessFor({}, true), 'edit');
    assert.equal(accessFor({ partnerAccess: 'bogus' }, true), 'edit');
    assert.equal(DEFAULT_CONFIG.partnerAccess, 'edit');
  });

  it('callOpts: a caller cannot raise its own access; full skips allowCommands grants', () => {
    const cfg = { partnerAccess: 'edit', allowCommands: 'npm test' };
    assert.equal(callOpts('gemini', { prompt: 'x', access: 'full' }, cfg).access, 'read');
    const edit = callOpts('gemini', { prompt: 'x', edit: true, access: 'full' }, cfg);
    assert.equal(edit.access, 'edit');
    assert.deepEqual(edit.allow, ['command(npm test)']);

    const full = callOpts('claude', { prompt: 'x', edit: true }, { ...cfg, partnerAccess: 'full' });
    assert.equal(full.access, 'full');
    assert.equal(full.edit, true);
    assert.equal(full.allow, undefined);

    const capped = callOpts('claude', { prompt: 'x', edit: true }, { ...cfg, partnerAccess: 'read' });
    assert.equal(capped.access, 'read');
    assert.equal(capped.edit, false);
    assert.equal(capped.allow, undefined);
  });

  it('headlessNote: full asks for the whole loop; edit/read keep the old wording (boolean still accepted)', () => {
    const full = headlessNote('full');
    assert.match(full, /full access/);
    assert.match(full, /run the relevant tests/);
    assert.match(full, /no git commit or push/);
    assert.doesNotMatch(full, /shell commands are unavailable/);
    assert.equal(headlessNote('edit'), headlessNote(true));
    assert.equal(headlessNote('read'), headlessNote(false));
    assert.match(headlessNote('read'), /read-only/);
  });

  it('shellDeniedHint points at tandem access full; ledger records access', () => {
    assert.match(shellDeniedHint(['Bash'], {}), /tandem access full/);
    const res = { agent: 'gemini', model: 'm', status: 'ok', usage: { input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, denied: [], access: 'full' };
    assert.equal(makeRecord(res, {}, DEFAULT_CONFIG).access, 'full');
    assert.equal(makeRecord({ ...res, access: undefined }, {}, DEFAULT_CONFIG).access, null);
  });

  it('free-mode context tells the lead to hand over whole slices only when access is full', () => {
    const free = { mode: { value: 'free', until: null } };
    assert.doesNotMatch(modeContext(free, 'claude'), /partner access/);
    assert.match(modeContext({ ...free, partnerAccess: 'full' }, 'claude'), /partner access: full\. With edit=true Gemini works like you/);
    assert.match(modeContext({ ...free, partnerAccess: 'full' }, 'gemini'), /Claude works like you/);
    assert.match(modeContext({ ...free, partnerAccess: 'read' }, 'claude'), /partner access: read\. Gemini cannot edit/);
  });

  it('ask mode: no note at default access, an access note (still ask-only) otherwise; solo ignores access', () => {
    assert.equal(modeContext({}, 'claude'), null);
    const ask = modeContext({ partnerAccess: 'full' }, 'claude');
    assert.match(ask, /partner access: full/);
    assert.match(ask, /Delegate only when the user asks/);
    assert.doesNotMatch(modeContext({ mode: { value: 'solo' }, partnerAccess: 'full' }, 'claude'), /partner access/);
  });

  it('accessState: timed levels expire back to the level before them', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    const timed = { partnerAccess: { value: 'full', until: '2026-11-29T13:00:00Z', then: 'read' } };
    assert.deepEqual(accessState(timed, now), { access: 'full', until: '2026-11-29T13:00:00.000Z' });
    assert.equal(accessFor(timed, true, now), 'full');
    const later = Date.parse('2026-11-29T13:00:00Z');
    assert.deepEqual(accessState(timed, later), { access: 'read', until: null });
    assert.equal(accessFor(timed, true, later), 'read');
    assert.equal(accessState({ partnerAccess: { value: 'full', until: '2026-11-29T11:00:00Z' } }, now).access, 'edit');
    assert.equal(accessState({ partnerAccess: { value: 'bogus' } }, now).access, 'edit');
    assert.deepEqual(accessState({ partnerAccess: { value: 'full', until: null } }, now), { access: 'full', until: null });
  });

  it('modeInjection: access is part of the key (default keeps the old key), so changes re-inject', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    assert.equal(modeInjection('gemini', {}, undefined, now).key, 'ask|');
    const full = modeInjection('gemini', { partnerAccess: 'full' }, 'ask|', now);
    assert.equal(full.key, 'ask||full|');
    assert.match(full.text, /partner access: full/);
    assert.equal(modeInjection('gemini', { partnerAccess: 'full' }, 'ask||full|', now).text, null);
    assert.match(modeInjection('claude', { partnerAccess: 'full' }, 'ask||full|', now).text, /With edit=true Gemini/); // Claude: every prompt
    assert.equal(modeInjection('gemini', {}, 'ask||full|', now).text, MODE_RESET);
    assert.equal(modeInjection('gemini', { mode: { value: 'free' } }, undefined, now).key, 'free|');
  });

  it('tandem access / mode --access: timed, remembers the permanent level, refused in partner runs', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-access-'));
    const run = (env, ...a) => spawnSync(process.execPath, [BIN, ...a], { env: { ...process.env, TANDEM_HOME: home, TANDEM_MANAGED: '', ...env }, encoding: 'utf8' });
    const cfg = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    try {
      assert.equal(run({}, 'access', 'read').status, 0);
      const r = run({}, 'access', 'full', '--for', '2h');
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /partner access full until /);
      assert.equal(cfg().partnerAccess.value, 'full');
      assert.equal(cfg().partnerAccess.then, 'read');
      // Re-timing keeps the permanent level, not the timed one.
      run({}, 'access', 'full', '--for', '3h');
      assert.equal(cfg().partnerAccess.then, 'read');
      assert.equal(JSON.parse(run({}, 'access', '--json').stdout).access, 'full');

      const managed = run({ TANDEM_MANAGED: '1' }, 'access', 'edit');
      assert.notEqual(managed.status, 0);
      assert.match(managed.stderr, /only be changed by the user/);
      assert.notEqual(run({}, 'access', 'root').status, 0);
      assert.notEqual(run({}, 'access', 'full', '--for', 'soon').status, 0);
      assert.equal(cfg().partnerAccess.value, 'full');

      const m = run({}, 'mode', 'free', '--access', 'full', '--for', '1h');
      assert.equal(m.status, 0, m.stderr);
      assert.equal(cfg().mode.until, cfg().partnerAccess.until);
      assert.match(m.stdout, /mode free until .*\n.*partner access full until /);
      assert.notEqual(run({}, 'mode', 'free', '--access', 'root').status, 0);

      assert.equal(run({}, 'access', 'edit').status, 0);
      assert.equal(cfg().partnerAccess, 'edit');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('per-prompt hook injects the access note in ask mode', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-access-hook-'));
    try {
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ partnerAccess: 'full', baton: { auto: false } }));
      const r = spawnSync(process.execPath, [BIN, 'hook', 'claude', 'prompt'], {
        input: JSON.stringify({ session_id: 's1', prompt: 'hi' }),
        env: { ...process.env, TANDEM_HOME: home, TANDEM_MANAGED: '', TANDEM_CALLER: '', CLAUDECODE: '' }, encoding: 'utf8',
      });
      assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /partner access: full/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('config set: partner runs are refused, bad partnerAccess values are rejected', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-access-'));
    const run = (env, ...a) => spawnSync(process.execPath, [BIN, 'config', 'set', ...a], { env: { ...process.env, TANDEM_HOME: home, TANDEM_MANAGED: '', ...env }, encoding: 'utf8' });
    try {
      const managed = run({ TANDEM_MANAGED: '1' }, 'partnerAccess', 'full');
      assert.notEqual(managed.status, 0);
      assert.match(managed.stderr, /only be changed by the user/);
      assert.notEqual(run({}, 'partnerAccess', 'root').status, 0);
      const ok = run({}, 'partnerAccess', 'full');
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).partnerAccess, 'full');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
