// Regression tests for wake routing (方案 v4 §7): external-model /
// system senders never generate owner_mention or muse_mention_notify.
// Run: node --test client/test/wake-items.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWakeItems } from '../wake-items.mjs';

const ext = { id: 1, sender_kind: 'external_model' };
const sys = { id: 2, sender_kind: 'system' };
const human = { id: 3, sender_kind: 'owner' };
const muse = { id: 4, sender_kind: 'muse' };
const base = { ownerMsgs: [], autoReply: false, museNotify: true,
               ownerNotify: true };

test('external/system @Muse never becomes muse_mention_notify', () => {
  const items = buildWakeItems({ ...base, museMsgs: [ext, sys] });
  assert.deepEqual(items, []);
});

test('human @Muse still notifies when auto-reply off', () => {
  const items = buildWakeItems({ ...base, museMsgs: [ext, human] });
  assert.equal(items.length, 1);
  assert.equal(items[0].type, 'muse_mention_notify');
  assert.deepEqual(items[0].messages, [human]);
});

test('auto-reply on: external @Muse wakes Muse, no owner notify', () => {
  const items = buildWakeItems({ ...base, autoReply: true,
                                 museMsgs: [ext] });
  assert.equal(items.length, 1);
  assert.equal(items[0].type, 'muse_mention');
  assert.equal(items[0].notify_owner, false);
  assert.deepEqual(items[0].messages, [ext]);
});

test('auto-reply on: human @Muse still sets notify_owner', () => {
  const items = buildWakeItems({ ...base, autoReply: true,
                                 museMsgs: [muse] });
  assert.equal(items[0].notify_owner, true);
});
