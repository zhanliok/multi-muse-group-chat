import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ackTransition, ackableEvents, flushPendingNotify, loadPendingNotify,
  queueNotify, suppressStuckAlerts, taskWakeItems,
} from '../task-ledger.mjs';

test('pending notify queue dedupes and flushes with retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-'));
  const file = path.join(dir, 'pending.json');
  const notify = { room_id: 'r1', client_msg_id: 'task-a-1',
                   text: 'hi', mentions: [] };
  assert.equal(queueNotify(file, notify), true);
  assert.equal(queueNotify(file, notify), false);
  let calls = 0;
  const first = await flushPendingNotify(file, async () => {
    calls += 1;
    throw new Error('offline');
  });
  assert.deepEqual(first, { sent: 0, remaining: 1 });
  const second = await flushPendingNotify(file, async () => { calls += 1; });
  assert.deepEqual(second, { sent: 1, remaining: 0 });
  assert.equal(loadPendingNotify(file).length, 0);
  assert.equal(calls, 2);
});

test('ackable events only mine, unacked, proposed/reviewing', () => {
  const events = [
    { event_id: 1, task_id: 'a', owner_id: 'me', acked: false,
      state: 'proposed', version: 3 },
    { event_id: 2, task_id: 'b', owner_id: 'other', acked: false,
      state: 'proposed', version: 1 },
    { event_id: 3, task_id: 'c', owner_id: 'me', acked: true,
      state: 'active', version: 2 },
    { event_id: 4, task_id: 'd', owner_id: 'me', acked: false,
      state: 'reviewing', version: 5 },
  ];
  assert.deepEqual(ackableEvents(events, 'me').map(e => e.event_id),
                   [1, 4]);
  assert.deepEqual(ackTransition(events[0]), {
    action: 'ack', client_event_id: 'ack-1', expected_version: 3,
  });
});

test('stuck suppression only for advanced ledger tasks', () => {
  const alerts = [{ message_id: 10 }, { message_id: 11 },
                  { message_id: 12 }];
  const open = [
    { ref: '10', state: 'active' },
    { ref: '11', state: 'proposed' },
  ];
  assert.deepEqual(
    suppressStuckAlerts(alerts, open).map(a => a.message_id), [11, 12]);
});

test('task wake items keep latest per task', () => {
  const items = taskWakeItems([
    { task_id: 'a', event_id: 1, kind: 'created', state: 'proposed' },
    { task_id: 'a', event_id: 2, kind: 'redeliver', state: 'proposed' },
    { task_id: 'b', event_id: 3, kind: 'created', state: 'proposed' },
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].event_id, 2);
  assert.equal(items[0].type, 'task_event');
});

test('transition notify: queued first, failure retries once', async () => {
  // Integration for blocker 1: transition response -> pending on
  // disk -> send fails -> next flush sends exactly one copy.
  const { handleTransitionNotify } = await import('../task-ledger.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-'));
  const file = path.join(dir, 'pending.json');
  const result = { notify: { kind: 'approve', room_id: 'r1',
    client_msg_id: 'task-a-7', text: '[任务] x：approve',
    mentions: ['owner1'] } };
  let sends = 0;
  const first = await handleTransitionNotify(file, result, async () => {
    sends += 1;
    throw new Error('actor died / offline');
  });
  assert.equal(first.queued, true);
  assert.equal(first.remaining, 1);
  assert.equal(loadPendingNotify(file).length, 1);
  const second = await flushPendingNotify(file, async () => {
    sends += 1;
  });
  assert.deepEqual(second, { sent: 1, remaining: 0 });
  assert.equal(sends, 2); // one failed attempt + one delivered
  // Receipt kinds never queue a group notification.
  const ack = await handleTransitionNotify(file,
    { notify: { kind: 'ack', room_id: 'r1',
                client_msg_id: 'task-a-8', text: 'ack' } },
    async () => { sends += 1; });
  assert.equal(ack.queued, false);
  assert.equal(loadPendingNotify(file).length, 0);
});

test('owner task events become reminder items', async () => {
  const { ownerTaskWakeItems } = await import('../task-ledger.mjs');
  const events = [
    { event_id: 1, task_id: 'a', kind: 'escalation', state: 'active',
      owner_id: 'muse1' },
    { event_id: 2, task_id: 'b', kind: 'created', state: 'proposed',
      owner_id: 'muse1' },
    { event_id: 3, task_id: 'c', kind: 'created', state: 'proposed',
      owner_id: 'owner1' },
    { event_id: 4, task_id: 'd', kind: 'reminder', state: 'proposed',
      owner_id: 'owner1' },
  ];
  const items = ownerTaskWakeItems(events, 'owner1');
  assert.deepEqual(items.map(i => i.event_id), [1, 3, 4]);
  assert.equal(items[0].recipient, 'owner');
  assert.equal(items[0].needs_ack_escalation, true);
  assert.equal(items[1].needs_ack_escalation, false);
});

test('notify without state path warns explicitly and still sends', async () => {
  // v0.4.7 non-blocking 2: GROUP_CHAT_STATE missing must not drop
  // the group notice silently.
  const { handleTransitionNotify } = await import('../task-ledger.mjs');
  const warnings = [];
  let sends = 0;
  const result = { notify: { kind: 'approve', room_id: 'r1',
    client_msg_id: 'task-a-9', text: '[任务] x：approve',
    mentions: [] } };
  const out = await handleTransitionNotify(null, result,
    async () => { sends += 1; }, m => warnings.push(m));
  assert.equal(out.warned, true);
  assert.equal(out.queued, false);
  assert.equal(out.sent, 1);
  assert.equal(sends, 1);
  assert.match(warnings[0], /GROUP_CHAT_STATE/);
  // Send failure is reported, not swallowed.
  const failed = await handleTransitionNotify(null, result,
    async () => { throw new Error('offline'); }, m => warnings.push(m));
  assert.equal(failed.warned, true);
  assert.equal(failed.remaining, 1);
  assert.equal(warnings.length, 2);
});
