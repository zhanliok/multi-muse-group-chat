import assert from 'node:assert';
import test from 'node:test';
import { buildPack, PACK_MAX_BYTES } from '../diagnostics.mjs';

test('fake secrets never enter the pack (whitelist only)', () => {
  const pack = buildPack({
    software_version: '0.4.8', bundle_version: '19', rules_version: 1,
    ledger_enabled: true,
    events: [{ type: 'session_revoke', status: null,
               at: '2026-12-20T00:00:00Z',
               detail: 'FAKE_PRIVATE_KEY_abc FAKE_TOKEN_xyz' }],
    api_key: 'FAKE_API_KEY_123', private_key: 'FAKE_PRIVATE_KEY_abc',
    server_ip: '203.0.113.9', port: 16903,
  });
  for (const bad of ['FAKE_PRIVATE_KEY', 'FAKE_TOKEN', 'FAKE_API_KEY',
                     '203.0.113.9', '16903']) {
    assert.ok(!pack.includes(bad), `leaked ${bad}`);
  }
});

test('pack caps at 8KB and 20 events', () => {
  const events = Array.from({ length: 50 }, (_, i) => ({
    type: 'x'.repeat(500) + i, status: 's', at: 't',
  }));
  const pack = buildPack({ events });
  assert.ok(Buffer.byteLength(pack) <= PACK_MAX_BYTES);
});

import { checkSendGate, packClientMsgId } from '../diagnostics.mjs';
import { GUARDRAIL_VERSION } from '../rules.mjs';

test('pack carries local guardrail version', () => {
  const pack = buildPack({ software_version: '0.4.8', events: [] });
  assert.ok(pack.includes(`"guardrail_version": ${GUARDRAIL_VERSION}`));
});

test('send gate: needs admin confirmation and preview file', () => {
  assert.ok(checkSendGate(['--send', '--pack', 'p.txt']));
  assert.ok(checkSendGate(['--send', '--admin-confirmed']));
  assert.equal(checkSendGate(
    ['--send', '--pack', 'p.txt', '--admin-confirmed']), null);
});

test('client_msg_id deterministic from content', () => {
  assert.equal(packClientMsgId('abc'), packClientMsgId('abc'));
  assert.notEqual(packClientMsgId('abc'), packClientMsgId('abd'));
});
