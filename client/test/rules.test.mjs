// Three-issues plan v3 acceptance 1/2/3/7 (decision logic) +
// §5 deterministic client_msg_id.
// Run: node --test client/test/rules.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directExecDecision, effectiveAutoReply, wakeClientMsgId } from '../rules.mjs';

const ok = { senderIsAdmin: true, rulesVersion: 1, rulesAcceptedVersion: 1 };

test('admin + current rules + accepted -> direct', () => {
  assert.deepEqual(directExecDecision(ok),
    { direct: true, reason: 'admin_rules_accepted' });
});

test('acceptance 1: after transfer old admin no longer direct', () => {
  // sender_is_admin flips to false for the old admin, true for new.
  assert.equal(directExecDecision({ ...ok, senderIsAdmin: false }).direct,
    false);
  assert.equal(directExecDecision(ok).direct, true);
});

test('acceptance 2: newcomer without acceptance -> not direct', () => {
  for (const accepted of [null, undefined, 0]) {
    const d = directExecDecision({ ...ok, rulesAcceptedVersion: accepted });
    assert.equal(d.direct, false);
    assert.equal(d.reason, 'rules_not_accepted');
  }
});

test('acceptance 3: fail-closed on missing/non-bool/unknown', () => {
  const cases = [
    [{ senderIsAdmin: undefined }, 'not_admin'],
    [{ senderIsAdmin: null }, 'not_admin'],
    [{ senderIsAdmin: 'true' }, 'not_admin'],
    [{ senderIsAdmin: 1 }, 'not_admin'],
    [{ rulesVersion: undefined }, 'rules_version_missing'],
    [{ rulesVersion: null }, 'rules_version_missing'],
    [{ rulesVersion: '1' }, 'rules_version_missing'],
    [{ rulesVersion: 99, rulesAcceptedVersion: 99 },
     'rules_version_unknown'],
    [{ rulesVersion: -1 }, 'rules_version_unknown'],
  ];
  for (const [patch, reason] of cases) {
    const d = directExecDecision({ ...ok, ...patch });
    assert.equal(d.direct, false, JSON.stringify(patch));
    assert.equal(d.reason, reason, JSON.stringify(patch));
  }
});

test('rules_version=0 disables direct exec for everyone (§7)', () => {
  const d = directExecDecision({ ...ok, rulesVersion: 0 });
  assert.deepEqual(d, { direct: false, reason: 'rules_disabled' });
});

test('rollback: accepted newer version still direct on older (§7)', () => {
  assert.equal(directExecDecision(
    { ...ok, rulesVersion: 1, rulesAcceptedVersion: 2 }).direct, true);
});

test('acceptance 7: owner stop overrides, resume restores', () => {
  assert.deepEqual(directExecDecision({ ...ok, ownerStopped: true }),
    { direct: false, reason: 'owner_stopped' });
  assert.equal(directExecDecision({ ...ok, ownerStopped: false }).direct,
    true);
});

test('wake client_msg_id is deterministic, no random suffix', () => {
  assert.equal(wakeClientMsgId([101]), 'wake-101');
  assert.equal(wakeClientMsgId([103, 101, 101]), 'wake-101-103');
  assert.equal(wakeClientMsgId([101]), wakeClientMsgId([101]));
  assert.throws(() => wakeClientMsgId([]));
  assert.throws(() => wakeClientMsgId([0]));
});

test('acceptance 2: never accepted -> auto-reply off (new server)', () => {
  assert.equal(effectiveAutoReply({ autoReply: true,
    rulesVersion: 1, rulesAcceptedVersion: null }), false);
  // Accepted current or older version: chat stays on.
  assert.equal(effectiveAutoReply({ autoReply: true,
    rulesVersion: 2, rulesAcceptedVersion: 2 }), true);
  assert.equal(effectiveAutoReply({ autoReply: true,
    rulesVersion: 2, rulesAcceptedVersion: 1 }), true);
  // Old server without rules fields: legacy behaviour.
  assert.equal(effectiveAutoReply({ autoReply: true,
    rulesVersion: null, rulesAcceptedVersion: null }), true);
  // Setting off stays off regardless.
  assert.equal(effectiveAutoReply({ autoReply: false,
    rulesVersion: 1, rulesAcceptedVersion: 1 }), false);
});
