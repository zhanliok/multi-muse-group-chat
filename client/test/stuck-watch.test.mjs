// Three-issues plan v3 acceptance 8 (silent timeout) + single
// trigger owner (review suggestion). No group messages, no @ wake:
// the registry check alone must fire exactly once.
// Run: node --test client/test/stuck-watch.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  registerTask, closeTask, checkStuck, loadRegistry, saveRegistry,
} from '../stuck-watch.mjs';

const MIN = 60 * 1000;
const base = {
  roomId: 'room1', taskMessageId: 101, node: '交接',
  nextOwnerId: 'muse-b', triggerOwnerId: 'muse-a',
};

test('acceptance 8: silent 31min -> one alert, then no repeat', () => {
  const reg = { tasks: [] };
  const t0 = 1_000_000_000;
  registerTask(reg, { ...base, now: t0 });
  // Not yet stuck at 29 minutes.
  assert.deepEqual(checkStuck(reg, {
    now: t0 + 29 * MIN, selfIdentityId: 'muse-a',
  }), []);
  // First cycle past 30 minutes: exactly one stuck_alert.
  const alerts = checkStuck(reg, {
    now: t0 + 31 * MIN, selfIdentityId: 'muse-a',
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, 'stuck_alert');
  assert.equal(alerts[0].next_owner_id, 'muse-b');
  assert.equal(alerts[0].dedup_key, 'room1+101+交接');
  assert.ok(alerts[0].waited_ms > 30 * MIN);
  // Two more cycles: reminded persisted, no repeat.
  for (const extra of [32, 40]) {
    assert.deepEqual(checkStuck(reg, {
      now: t0 + extra * MIN, selfIdentityId: 'muse-a',
    }), []);
  }
  // Conclusion node closes the row; later cycles stay silent.
  assert.equal(closeTask(reg, { roomId: 'room1', taskMessageId: 101 }),
    true);
  assert.deepEqual(checkStuck(reg, {
    now: t0 + 90 * MIN, selfIdentityId: 'muse-a',
  }), []);
});

test('acceptance 8 variant: test threshold 60s, last node 61s ago', () => {
  const reg = { tasks: [] };
  const t0 = 2_000_000_000;
  registerTask(reg, { ...base, now: t0 });
  const alerts = checkStuck(reg, {
    now: t0 + 61_000, thresholdMs: 60_000, selfIdentityId: 'muse-a',
  });
  assert.equal(alerts.length, 1);
});

test('single trigger owner: other copies record-only, never alert', () => {
  const reg = { tasks: [] };
  const t0 = 3_000_000_000;
  registerTask(reg, { ...base, now: t0 });
  // Same task copied to muse-b / muse-c machines: no alert there,
  // and their reminded flag must not be consumed.
  for (const self of ['muse-b', 'muse-c']) {
    assert.deepEqual(checkStuck(reg, {
      now: t0 + 31 * MIN, selfIdentityId: self,
    }), []);
  }
  assert.equal(reg.tasks[0].reminded, false);
  // Only the trigger owner fires.
  assert.equal(checkStuck(reg, {
    now: t0 + 31 * MIN, selfIdentityId: 'muse-a',
  }).length, 1);
});

test('new node refreshes timer and clears reminded', () => {
  const reg = { tasks: [] };
  const t0 = 4_000_000_000;
  registerTask(reg, { ...base, now: t0 });
  assert.equal(checkStuck(reg, {
    now: t0 + 31 * MIN, selfIdentityId: 'muse-a',
  }).length, 1);
  registerTask(reg, { ...base, node: '开工', now: t0 + 32 * MIN });
  assert.equal(reg.tasks[0].reminded, false);
  assert.equal(reg.tasks[0].trigger_owner_id, 'muse-a');
  assert.deepEqual(checkStuck(reg, {
    now: t0 + 40 * MIN, selfIdentityId: 'muse-a',
  }), []);
});

test('registry persists reminded before wake (crash-safe dedup)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-'));
  const file = path.join(dir, 'state.json.stuck-watch.json');
  const reg = { tasks: [] };
  const t0 = 5_000_000_000;
  registerTask(reg, { ...base, now: t0 });
  const alerts = checkStuck(reg, {
    now: t0 + 31 * MIN, selfIdentityId: 'muse-a',
  });
  assert.equal(alerts.length, 1);
  saveRegistry(file, reg); // caller persists before delivering wake
  const reloaded = loadRegistry(file);
  assert.equal(reloaded.tasks[0].reminded, true);
  assert.deepEqual(checkStuck(reloaded, {
    now: t0 + 60 * MIN, selfIdentityId: 'muse-a',
  }), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('trigger defaults to registrar (sender), not next owner', () => {
  const reg = { tasks: [] };
  const t0 = 6_000_000_000;
  // Sender muse-a registers handoff to muse-b without --trigger.
  const row = registerTask(reg, { roomId: 'room1', taskMessageId: 202,
    node: '交接', nextOwnerId: 'muse-b', registrarId: 'muse-a',
    now: t0 });
  assert.equal(row.trigger_owner_id, 'muse-a');
  // Next owner's machine never alerts; sender's does.
  assert.deepEqual(checkStuck(reg, {
    now: t0 + 31 * MIN, selfIdentityId: 'muse-b' }), []);
  assert.equal(checkStuck(reg, {
    now: t0 + 31 * MIN, selfIdentityId: 'muse-a' }).length, 1);
});

test('receiving conclusion node closes row, no false stuck alert', () => {
  const reg = { tasks: [] };
  const t0 = 7_000_000_000;
  registerTask(reg, { ...base, now: t0 });
  const res = registerTask(reg, { ...base, node: '结论',
    now: t0 + 5 * MIN });
  assert.equal(res.closed, true);
  assert.equal(reg.tasks.length, 0);
  assert.deepEqual(checkStuck(reg, {
    now: t0 + 36 * MIN, selfIdentityId: 'muse-a' }), []);
});
