// Wake-miss fix plan §4/§6: ack evidence, redelivery and the
// owner alert, exercised through poll-once recovery against a dead
// baseUrl (recovery runs before polling; silent poll error means
// "no wake this cycle"). Run: node --test client/test/poll-once-ack.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ENTRIES, recordSent } from '../sent-log.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60 * 1000;

function setup(tasks, sent = [], extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-ack-'));
  const statePath = path.join(dir, 'state.json');
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    baseUrl: 'http://127.0.0.1:1',
    identities: {
      owner: { id: 'owner-1', keyFile: path.join(dir, 'o.key') },
      muse: { id: 'muse-a', keyFile: path.join(dir, 'm.key') },
    },
  }));
  fs.writeFileSync(statePath, JSON.stringify(
    { museAfter: 0, ownerAfter: 0, autoReply: true }));
  fs.writeFileSync(statePath + '.tasks.json', JSON.stringify({ tasks }));
  fs.writeFileSync(statePath + '.sent.json', JSON.stringify({ sent }));
  // Throttle archive/usage spawns: fresh stamps make poll-once skip.
  fs.writeFileSync(path.join(dir, '.archive-state.json'), '{}');
  fs.writeFileSync(path.join(dir, '.usage-sync-stamp'),
    String(Date.now()));
  const env = {
    ...process.env,
    GROUP_CHAT_CONFIG: configPath,
    GROUP_CHAT_STATE: statePath,
    GROUP_CHAT_ARCHIVE_DIR: dir,
    ...extraEnv,
  };
  const run = () => JSON.parse(execFileSync(
    process.execPath, [path.join(here, '..', 'poll-once.mjs')],
    { env, encoding: 'utf8', timeout: 30000 }).trim());
  const readTasks = () => JSON.parse(
    fs.readFileSync(statePath + '.tasks.json', 'utf8')).tasks;
  return { dir, run, readTasks };
}

function mentionTask({
  ids = [101], attempts = 1, ageMs = 11 * MIN, ack = true,
  status = 'processing', extraItems = [],
} = {}) {
  const now = Date.now();
  return {
    id: 'muse_mention:' + ids.join(','),
    status, attempts, ack_required: ack,
    created_at: now - ageMs, updated_at: now - ageMs,
    payload: { items: [
      { type: 'muse_mention',
        messages: ids.map(id => ({ id, room_id: 'room1' })) },
      ...extraItems,
    ] },
  };
}

const record = (id, clientMsgId = 'wake-' + id) =>
  ({ message_id: id, client_msg_id: clientMsgId, at: Date.now() });

test('disposition record completes the task, no redelivery', () => {
  const { dir, run, readTasks } = setup([mentionTask()], [record(101)]);
  assert.equal(run().decision, 'silent');
  assert.equal(readTasks()[0].status, 'completed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('no-reply disposition completes a pure-confirmation task', () => {
  const { dir, run, readTasks } = setup(
    [mentionTask()], [record(101, 'no-reply')]);
  assert.equal(run().decision, 'silent');
  assert.equal(readTasks()[0].status, 'completed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('unacked inside the 10-minute window stays processing', () => {
  const { dir, run, readTasks } = setup([mentionTask({ ageMs: 5 * MIN })]);
  assert.equal(run().decision, 'silent');
  const [task] = readTasks();
  assert.equal(task.status, 'processing');
  assert.equal(task.attempts, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('unacked past the window redelivers as attempt 2', () => {
  const { dir, run, readTasks } = setup([mentionTask()]);
  const out = run();
  assert.equal(out.decision, 'wake');
  assert.equal(out.payload.redelivery_attempt, 2);
  assert.equal(out.payload.items[0].type, 'muse_mention');
  const [task] = readTasks();
  assert.equal(task.status, 'processing');
  assert.equal(task.attempts, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('batch missing one disposition redelivers whole batch', () => {
  const { dir, run } = setup(
    [mentionTask({ ids: [101, 102] })], [record(101)]);
  const out = run();
  assert.equal(out.decision, 'wake');
  assert.deepEqual(
    out.payload.items[0].messages.map(m => m.id), [101, 102]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mixed batch redelivery keeps owner item, flags the round', () => {
  const { dir, run } = setup([mentionTask({ extraItems: [
    { type: 'owner_mention', messages: [{ id: 201, room_id: 'room1' }] },
  ] })]);
  const out = run();
  assert.equal(out.decision, 'wake');
  assert.equal(out.payload.redelivery_attempt, 2);
  assert.deepEqual(out.payload.items.map(i => i.type),
    ['muse_mention', 'owner_mention']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('third attempt unacked fails with exactly one owner alert', () => {
  const { dir, run, readTasks } = setup([mentionTask({ attempts: 3 })]);
  const out = run();
  assert.equal(out.decision, 'wake');
  assert.equal(out.payload.items.length, 1);
  assert.equal(out.payload.items[0].type, 'wake_failed_alert');
  assert.deepEqual(out.payload.items[0].message_ids, [101]);
  assert.deepEqual(out.payload.items[0].room_ids, ['room1']);
  assert.equal(out.payload.items[0].attempts, 3);
  const [task] = readTasks();
  assert.equal(task.status, 'failed');
  assert.equal(task.owner_alerted, true);
  // Next cycle: no second alert.
  assert.equal(run().decision, 'silent');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('legacy task without ack_required completes as before', () => {
  const task = mentionTask({ ack: undefined });
  delete task.ack_required;
  const { dir, run, readTasks } = setup([task]);
  assert.equal(run().decision, 'silent');
  assert.equal(readTasks()[0].status, 'completed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('non-muse_mention batch is not ack-checked', () => {
  const now = Date.now();
  const task = {
    id: 'owner_mention:201', status: 'processing', attempts: 1,
    ack_required: false,
    created_at: now - 11 * MIN, updated_at: now - 11 * MIN,
    payload: { items: [
      { type: 'owner_mention', messages: [{ id: 201, room_id: 'room1' }] },
    ] },
  };
  const { dir, run, readTasks } = setup([task]);
  assert.equal(run().decision, 'silent');
  assert.equal(readTasks()[0].status, 'completed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('GROUP_CHAT_REDELIVER_MS shortens the ack window', () => {
  const { dir, run } = setup(
    [mentionTask({ ageMs: 2000 })], [],
    { GROUP_CHAT_REDELIVER_MS: '1000' });
  const out = run();
  assert.equal(out.decision, 'wake');
  assert.equal(out.payload.redelivery_attempt, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sent-log cap holds 1000 disposition records', () => {
  const log = { sent: [] };
  for (let i = 1; i <= MAX_ENTRIES + 5; i++) recordSent(log, i, 'no-reply');
  assert.equal(MAX_ENTRIES, 1000);
  assert.equal(log.sent.length, 1000);
  assert.equal(log.sent[0].message_id, 6);
  assert.equal(log.sent.at(-1).message_id, MAX_ENTRIES + 5);
});
