// Three-issues plan v3 acceptance 5 caps (countable limits only)
// + §5 layer-2 sent log. Run: node --test client/test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatRecord, parseRecord, checkRecordAllowed, checkReplyAllowed,
  MAX_RECORDS_PER_TASK,
} from '../sidechat-record.mjs';
import { loadSentLog, hasSent, recordSent } from '../sent-log.mjs';

const rec = (status, next = '技术0807出v2') => formatRecord({
  room: '项目研发', messageId: 101, status, next,
  link: 'PR#3', rulesVersion: 1,
});

test('record format round-trips and stays within 200 chars', () => {
  const text = rec('交接');
  assert.ok([...text].length <= 200);
  assert.deepEqual(parseRecord(text), {
    room: '项目研发', messageId: 101, status: '交接',
    next: '技术0807出v2', link: 'PR#3', rulesVersion: 1,
  });
  assert.equal(parseRecord('随便一句话'), null);
  assert.throws(() => formatRecord({
    room: '项目研发', messageId: 101, status: '交接',
    next: '长'.repeat(300), rulesVersion: 1,
  }));
});

test('dedup key room+message+status blocks resend', () => {
  const existing = [rec('开工'), rec('交接')];
  assert.deepEqual(checkRecordAllowed(existing, rec('交接')),
    { ok: false, reason: 'duplicate' });
  assert.equal(checkRecordAllowed(existing, rec('卡住')).ok, true);
});

test('cap: at most 8 records per task', () => {
  const existing = Array.from({ length: MAX_RECORDS_PER_TASK },
    (_, i) => rec('节点' + i));
  assert.deepEqual(checkRecordAllowed(existing, rec('结论')),
    { ok: false, reason: 'too_many_records' });
  // Other tasks do not count against this one.
  const other = formatRecord({
    room: '项目研发', messageId: 999, status: '结论',
    next: '-', rulesVersion: 1,
  });
  assert.equal(checkRecordAllowed(existing.slice(0, 7), other).ok, true);
});

test('side-chat reply cap 100 chars or none', () => {
  assert.equal(checkReplyAllowed(null).ok, true);
  assert.equal(checkReplyAllowed('').ok, true);
  assert.equal(checkReplyAllowed('好'.repeat(100)).ok, true);
  assert.equal(checkReplyAllowed('好'.repeat(101)).ok, false);
});

test('sent log: duplicate wake reply is detectable before resend', () => {
  const log = { sent: [] };
  assert.equal(hasSent(log, 101), false);
  recordSent(log, 101, 'wake-101', 123);
  assert.equal(hasSent(log, 101), true);
  recordSent(log, 101, 'wake-101', 456); // idempotent
  assert.equal(log.sent.length, 1);
  assert.deepEqual(loadSentLog('/nonexistent/sent.json'), { sent: [] });
});
