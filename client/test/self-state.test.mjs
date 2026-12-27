// Self-state sender plan v3 §6: default TTLs, --ttl validation,
// dedup skip/renewal/--force, failure leaves no record, invalid
// state rejected, fixed api parameters, state change bypasses
// dedup (busy->reporting->idle incl. reporting hold), missing or
// corrupt dedup file, missing env vars named and nothing sent.
// Run: node --test client/test/self-state.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_TTL_S, parseArgs, readRecord, sendSelfState,
  selfStateRecordPath,
} from '../self-state.mjs';

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-state-'));
  const env = {
    GROUP_CHAT_CONFIG: path.join(dir, 'config.json'),
    GROUP_CHAT_STATE: path.join(dir, 'state.json'),
  };
  const calls = [];
  let failNext = false;
  const apiFn = async (config, who, method, pathArg, body, opts) => {
    calls.push({ config, who, method, path: pathArg, body, opts });
    if (failNext) { failNext = false; throw new Error('network down'); }
    return { ok: true };
  };
  const loadConfigFn = () => ({ baseUrl: 'https://example.invalid' });
  const send = (state, extra = {}) => sendSelfState({
    state, env, apiFn, loadConfigFn, ...extra,
  });
  return { dir, env, calls, send,
           failOnce: () => { failNext = true; },
           recordFile: selfStateRecordPath(env) };
}

test('four states use default TTLs and fixed api parameters', async () => {
  const h = harness();
  let now = 1_000_000;
  for (const state of ['busy', 'reporting', 'waiting_owner', 'idle']) {
    now += 60_000; // stay outside the reporting hold window
    const out = await h.send(state, { now });
    assert.equal(out.skipped, false, state);
    assert.equal(out.ttl_s, DEFAULT_TTL_S[state], state);
  }
  assert.deepEqual(h.calls.map(c => c.body), [
    { state: 'busy', ttl_s: 900 },
    { state: 'reporting', ttl_s: 180 },
    { state: 'waiting_owner', ttl_s: 900 },
    { state: 'idle', ttl_s: 60 },
  ]);
  for (const c of h.calls) {
    assert.equal(c.who, 'muse');
    assert.equal(c.method, 'POST');
    assert.equal(c.path, '/scene-source/self-state');
    assert.deepEqual(c.opts, { attempts: 1, timeoutMs: 5000 });
  }
});

test('--ttl overrides; invalid ttl/state/args rejected, nothing sent', async () => {
  const h = harness();
  const out = await h.send('busy', { ttl: 30, now: 0 });
  assert.equal(out.ttl_s, 30);
  assert.equal(h.calls[0].body.ttl_s, 30);
  for (const bad of [0, 901, 1.5, NaN, '60']) {
    await assert.rejects(h.send('busy', { ttl: bad, now: 0 }), /invalid ttl/);
  }
  await assert.rejects(h.send('working', { now: 0 }), /invalid state/);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(parseArgs(['busy']), { state: 'busy', ttl: 900, force: false });
  assert.deepEqual(parseArgs(['idle', '--ttl', '5', '--force']),
    { state: 'idle', ttl: 5, force: true });
  assert.throws(() => parseArgs([]), /invalid state/);
  assert.throws(() => parseArgs(['busy', '--ttl', '0']), /invalid ttl/);
  assert.throws(() => parseArgs(['busy', '--ttl', '901']), /invalid ttl/);
  assert.throws(() => parseArgs(['busy', '--ttl', 'x']), /invalid ttl/);
  assert.throws(() => parseArgs(['busy', '--bogus']), /unknown argument/);
});

test('dedup: same state skipped while >600s remains, renewal at <=600s', async () => {
  const h = harness();
  const t0 = 1_000_000;
  await h.send('busy', { now: t0 });
  const skipped = await h.send('busy', { now: t0 + 299_000 });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'dedup');
  assert.equal(h.calls.length, 1);
  // Exactly 600s remaining is a renewal, not a skip (plan §4).
  const renewed = await h.send('busy', { now: t0 + 300_000 });
  assert.equal(renewed.skipped, false);
  assert.equal(h.calls.length, 2);
  assert.equal(readRecord(h.recordFile).expires_at, t0 + 300_000 + 900_000);
});

test('--force bypasses dedup and reporting hold', async () => {
  const h = harness();
  await h.send('busy', { now: 0 });
  const forced = await h.send('busy', { now: 1000, force: true });
  assert.equal(forced.skipped, false);
  await h.send('reporting', { now: 2000 });
  const idle = await h.send('idle', { now: 3000, force: true });
  assert.equal(idle.skipped, false);
  assert.equal(h.calls.length, 4);
});

test('state change bypasses dedup; idle held 20s after reporting', async () => {
  const h = harness();
  const t0 = 1_000_000;
  await h.send('busy', { now: t0 });
  const rep = await h.send('reporting', { now: t0 + 1000 });
  assert.equal(rep.skipped, false);
  const held = await h.send('idle', { now: t0 + 10_000 });
  assert.equal(held.skipped, true);
  assert.equal(held.reason, 'reporting_hold');
  assert.equal(h.calls.length, 2);
  const idle = await h.send('idle', { now: t0 + 21_000 });
  assert.equal(idle.skipped, false);
  assert.deepEqual(h.calls.map(c => c.body.state),
    ['busy', 'reporting', 'idle']);
});

test('failure sends nothing to record; next change retries', async () => {
  const h = harness();
  h.failOnce();
  await assert.rejects(h.send('busy', { now: 0 }), /network down/);
  assert.equal(fs.existsSync(h.recordFile), false);
  const out = await h.send('busy', { now: 1000 });
  assert.equal(out.skipped, false);
  assert.equal(readRecord(h.recordFile).state, 'busy');
});

test('missing/corrupt/invalid dedup file: send normally, rewrite', async () => {
  const h = harness();
  // Missing file is the harness default; corrupt and invalid shapes:
  for (const [i, content] of [
    'not json{', '[1]', '{"state":"bogus","sent_at":0,"expires_at":9e15}',
    '{"state":"busy","sent_at":"x","expires_at":9e15}',
  ].entries()) {
    fs.writeFileSync(h.recordFile, content);
    const out = await h.send('busy', { now: i * 1000 });
    assert.equal(out.skipped, false, content);
    assert.equal(readRecord(h.recordFile).state, 'busy', content);
  }
  assert.equal(h.calls.length, 4);
});

test('missing env var: error names it, nothing sent', async () => {
  const h = harness();
  for (const name of ['GROUP_CHAT_CONFIG', 'GROUP_CHAT_STATE']) {
    const env = { ...h.env };
    delete env[name];
    await assert.rejects(
      sendSelfState({ state: 'busy', env, now: 0,
                      apiFn: async () => { throw new Error('must not send'); },
                      loadConfigFn: () => ({}) }),
      new RegExp(`${name} not set`));
  }
  assert.equal(h.calls.length, 0);
});
