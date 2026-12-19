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
