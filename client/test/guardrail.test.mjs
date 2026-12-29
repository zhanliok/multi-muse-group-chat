// Guardrail-version plan v2 acceptance: equal = no notice; local
// older/newer/missing/corrupt/non-integer = notice with both
// versions, never crashes; unreadable template degrades to no
// notice. Local record representation fixed here (review point).
// Run: node --test client/test/guardrail.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GUARDRAIL_VERSION } from '../rules.mjs';
import {
  attachGuardrail, currentGuardrailStatus, GUARDRAIL_KEY_SECTIONS,
  guardrailPath, guardrailStatus, readLocalGuardrail,
  recordGuardrail,
} from '../guardrail.mjs';

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardrail-'));
  return path.join(dir, 'state.json.guardrail.json');
}

test('template version is a positive integer constant', () => {
  assert.equal(Number.isInteger(GUARDRAIL_VERSION), true);
  assert.equal(GUARDRAIL_VERSION >= 1, true);
});

test('equal versions: no mismatch, no notice', () => {
  assert.deepEqual(
    guardrailStatus({ template: 1, local: 1, local_state: 'ok' }),
    { template: 1, local: 1, mismatch: false,
      local_state: 'ok', notice: null });
});

test('local older / newer: mismatch, notice names both versions', () => {
  for (const [template, local] of [[2, 1], [1, 2]]) {
    const s = guardrailStatus({ template, local, local_state: 'ok' });
    assert.equal(s.mismatch, true);
    assert.equal(s.template, template);
    assert.equal(s.local, local);
    assert.match(s.notice, new RegExp(`模板 v${template}`));
    assert.match(s.notice, new RegExp(`本地护栏 v${local}`));
    assert.match(s.notice, /docs\/UPDATE\.md/);
    assert.match(s.notice, /guardrail\.mjs record/);
    // v7 self-check notice: key sections named, no record / no
    // disk-mirror edit, hooks.update + hooks.view read-back first.
    for (const name of GUARDRAIL_KEY_SECTIONS) {
      assert.ok(s.notice.includes(name), name);
    }
    assert.match(s.notice, /禁止 record/);
    assert.match(s.notice, /禁止改 ~\/hooks\/definitions\/\*\.json/);
    assert.match(s.notice, /hooks\.update/);
    assert.match(s.notice, /hooks\.view 读回验证/);
    assert.match(s.notice, /字符数（更新前后）/);
  }
});

test('missing/corrupt/non-integer record: local null, state fixed', () => {
  const cases = [
    ['missing', /本地无护栏版本记录/],
    ['corrupt', /本地护栏版本记录损坏/],
    ['non_integer', /本地护栏版本记录非整数/],
  ];
  for (const [state, text] of cases) {
    const s = guardrailStatus(
      { template: 1, local: null, local_state: state });
    assert.equal(s.mismatch, true, state);
    assert.equal(s.local, null, state);
    assert.equal(s.local_state, state);
    assert.match(s.notice, /模板 v1/);
    assert.match(s.notice, text);
  }
});

test('unreadable template degrades to null (no notice)', () => {
  // (undefined means "use the constant" via the default parameter)
  for (const template of [null, '1', 0, -1, 1.5, NaN]) {
    assert.equal(guardrailStatus({ template, local: 1 }), null,
      String(template));
  }
});

test('readLocalGuardrail: file states, never throws', () => {
  const file = tmpFile();
  assert.deepEqual(readLocalGuardrail(file),
    { local: null, local_state: 'missing' });
  assert.deepEqual(readLocalGuardrail(null),
    { local: null, local_state: 'missing' });
  fs.writeFileSync(file, 'not json{');
  assert.deepEqual(readLocalGuardrail(file),
    { local: null, local_state: 'corrupt' });
  fs.writeFileSync(file, '[1]');
  assert.deepEqual(readLocalGuardrail(file),
    { local: null, local_state: 'corrupt' });
  for (const bad of ['"1"', '1.5', 'null', 'true']) {
    fs.writeFileSync(file, `{"guardrail_version":${bad}}`);
    assert.deepEqual(readLocalGuardrail(file),
      { local: null, local_state: 'non_integer' }, bad);
  }
  fs.writeFileSync(file, '{"guardrail_version":3}');
  assert.deepEqual(readLocalGuardrail(file),
    { local: 3, local_state: 'ok' });
});

test('record then status: synced machine has no mismatch', () => {
  const file = tmpFile();
  const rec = recordGuardrail(file);
  assert.equal(rec.guardrail_version, GUARDRAIL_VERSION);
  const s = currentGuardrailStatus(file);
  assert.equal(s.mismatch, false);
  assert.equal(s.local, GUARDRAIL_VERSION);
  assert.throws(() => recordGuardrail(file, 0));
  assert.throws(() => recordGuardrail(null));
});

test('attachGuardrail injects field, mismatch does not block', () => {
  const file = tmpFile();
  const payload = attachGuardrail({ items: [] }, file);
  assert.equal(payload.guardrail.template, GUARDRAIL_VERSION);
  assert.equal(payload.guardrail.local, null);
  assert.equal(payload.guardrail.mismatch, true);
  recordGuardrail(file);
  const ok = attachGuardrail({ items: [] }, file);
  assert.equal(ok.guardrail.mismatch, false);
  assert.equal(ok.guardrail.notice, null);
});

test('path: GROUP_CHAT_GUARDRAIL overrides, else state suffix', () => {
  const prevG = process.env.GROUP_CHAT_GUARDRAIL;
  const prevS = process.env.GROUP_CHAT_STATE;
  try {
    process.env.GROUP_CHAT_GUARDRAIL = '/tmp/g.json';
    process.env.GROUP_CHAT_STATE = '/tmp/state.json';
    assert.equal(guardrailPath(), '/tmp/g.json');
    delete process.env.GROUP_CHAT_GUARDRAIL;
    assert.equal(guardrailPath(), '/tmp/state.json.guardrail.json');
    delete process.env.GROUP_CHAT_STATE;
    assert.equal(guardrailPath(), null);
  } finally {
    if (prevG === undefined) delete process.env.GROUP_CHAT_GUARDRAIL;
    else process.env.GROUP_CHAT_GUARDRAIL = prevG;
    if (prevS === undefined) delete process.env.GROUP_CHAT_STATE;
    else process.env.GROUP_CHAT_STATE = prevS;
  }
});

test('record prompt_chars: stored when given (trace only)', () => {
  const file = tmpFile();
  const rec = recordGuardrail(file, GUARDRAIL_VERSION, 6197);
  assert.equal(rec.prompt_chars, 6197);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.prompt_chars, 6197);
  assert.equal(raw.guardrail_version, GUARDRAIL_VERSION);
});

test('record prompt_chars: omitted stays absent (old format)', () => {
  const file = tmpFile();
  const rec = recordGuardrail(file);
  assert.equal('prompt_chars' in rec, false);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal('prompt_chars' in raw, false);
});

test('record prompt_chars: non-positive-integer rejected', () => {
  const file = tmpFile();
  for (const bad of [0, -1, 1.5, NaN, '6197', null]) {
    assert.throws(
      () => recordGuardrail(file, GUARDRAIL_VERSION, bad),
      /prompt_chars must be a positive integer/, String(bad));
  }
  assert.equal(fs.existsSync(file), false);
});
