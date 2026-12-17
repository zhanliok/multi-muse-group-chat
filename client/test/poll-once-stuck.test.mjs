// Acceptance 8 integration: poll-once alone (no group messages, no
// @ wake) fires stuck_alert for a silent overdue task, exactly once.
// Run: node --test client/test/poll-once-stuck.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerTask, saveRegistry, loadRegistry } from '../stuck-watch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('poll-once silent timeout fires stuck_alert once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-stuck-'));
  const statePath = path.join(dir, 'state.json');
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    baseUrl: 'http://127.0.0.1:1',
    identities: {
      owner: { id: 'owner-1', keyFile: path.join(dir, 'o.key') },
      muse: { id: 'muse-a', keyFile: path.join(dir, 'm.key') },
    },
  }));
  const registry = { tasks: [] };
  registerTask(registry, {
    roomId: 'room1', taskMessageId: 101, node: '交接',
    nextOwnerId: 'muse-b', triggerOwnerId: 'muse-a',
    now: Date.now() - 31 * 60 * 1000,
  });
  saveRegistry(statePath + '.stuck-watch.json', registry);
  const env = {
    ...process.env,
    GROUP_CHAT_CONFIG: configPath,
    GROUP_CHAT_STATE: statePath,
    GROUP_CHAT_ARCHIVE_DIR: dir,
  };
  const run = () => JSON.parse(execFileSync(
    process.execPath, [path.join(here, '..', 'poll-once.mjs')],
    { env, encoding: 'utf8', timeout: 30000 }).trim());

  const first = run();
  assert.equal(first.decision, 'wake');
  assert.equal(first.payload.items[0].type, 'stuck_alert');
  assert.equal(first.payload.items[0].next_owner_id, 'muse-b');
  assert.equal(
    loadRegistry(statePath + '.stuck-watch.json').tasks[0].reminded, true);

  // Next cycle: reminded persisted, no second alert (poll itself
  // fails against the dead baseUrl and reports silent).
  const second = run();
  assert.equal(second.decision, 'silent');
  fs.rmSync(dir, { recursive: true, force: true });
});
