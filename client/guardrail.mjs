// Wake-guardrail version sync (guardrail-version plan v2).
//
// The guardrail template lives in client/README.md; its version is
// the GUARDRAIL_VERSION constant in rules.mjs (single source, never
// parsed from the README). Each machine records which template
// version its own wake hook prompt has been synced to, in a small
// local file next to the state file:
//   GROUP_CHAT_GUARDRAIL, else GROUP_CHAT_STATE + '.guardrail.json'
// Content: {"guardrail_version": <int>, "synced_at": <ms>}.
//
// poll-once only READS this record and rides the comparison along in
// every wake payload as payload.guardrail = {template, local,
// mismatch, local_state, notice}. A mismatch never triggers a wake
// by itself; it is surfaced with the next wake. Only the sync step
// (docs/UPDATE.md checklist, after the hook prompt is updated)
// writes the record, via this file's CLI:
//   node guardrail.mjs record [version]   (default: template version)
//   node guardrail.mjs show
// Nothing here edits the hook or self-updates anything.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUARDRAIL_VERSION } from './rules.mjs';

export function guardrailPath() {
  if (process.env.GROUP_CHAT_GUARDRAIL) {
    return process.env.GROUP_CHAT_GUARDRAIL;
  }
  const state = process.env.GROUP_CHAT_STATE;
  return state ? state + '.guardrail.json' : null;
}

// Read the local record without ever throwing. local is the integer
// version or null; local_state says why null:
//   ok | missing (no file / no path) | corrupt (unreadable JSON or
//   not an object) | non_integer (guardrail_version not an integer)
export function readLocalGuardrail(file) {
  if (!file) return { local: null, local_state: 'missing' };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch { return { local: null, local_state: 'missing' }; }
  let data;
  try { data = JSON.parse(raw); } catch {
    return { local: null, local_state: 'corrupt' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { local: null, local_state: 'corrupt' };
  }
  if (!Number.isInteger(data.guardrail_version)) {
    return { local: null, local_state: 'non_integer' };
  }
  return { local: data.guardrail_version, local_state: 'ok' };
}

const LOCAL_STATE_TEXT = {
  missing: '本地无护栏版本记录',
  corrupt: '本地护栏版本记录损坏',
  non_integer: '本地护栏版本记录非整数',
};

// Pure comparison. Returns null when the template version itself is
// unreadable (non-integer / < 1): callers degrade to no notice and
// polling/waking carry on unaffected. Equal versions: mismatch
// false, notice null. Anything else (local older, local newer,
// missing/corrupt/non-integer record): mismatch true with a notice
// naming both versions and the next action.
export function guardrailStatus({
  template = GUARDRAIL_VERSION, local = null, local_state = 'missing',
} = {}) {
  if (!Number.isInteger(template) || template < 1) return null;
  const state = Number.isInteger(local) ? 'ok' : local_state;
  if (state === 'ok' && local === template) {
    return { template, local, mismatch: false,
             local_state: 'ok', notice: null };
  }
  const localText = state === 'ok'
    ? `本地护栏 v${local}` : (LOCAL_STATE_TEXT[state] || LOCAL_STATE_TEXT.missing);
  const notice = `护栏版本不一致：模板 v${template}，${localText}。`
    + '下一步：按 docs/UPDATE.md 同步清单对照 client/README.md '
    + '变更点同步本机唤醒 Hook 提示词，跑 client 测试后用 '
    + '`node client/guardrail.mjs record` 写本地记录，'
    + '并在群里回报软件版本+护栏版本。';
  return { template,
           local: state === 'ok' ? local : null,
           mismatch: true, local_state: state, notice };
}

// Current status for payload injection; never throws.
export function currentGuardrailStatus(file = guardrailPath()) {
  try {
    return guardrailStatus(readLocalGuardrail(file));
  } catch { return null; }
}

// Attach payload.guardrail in place. Degrades silently (no field)
// when the template version is unreadable; never blocks the wake.
export function attachGuardrail(payload, file = guardrailPath()) {
  try {
    const status = currentGuardrailStatus(file);
    if (status && payload && typeof payload === 'object') {
      payload.guardrail = status;
    }
  } catch { /* degrade: wake without guardrail notice */ }
  return payload;
}

// Write the local record. Called ONLY by the sync step after the
// hook prompt has actually been synced (or first join), never by
// poll-once.
export function recordGuardrail(file, version = GUARDRAIL_VERSION) {
  if (!file) throw new Error('set GROUP_CHAT_STATE or GROUP_CHAT_GUARDRAIL');
  if (!Number.isInteger(version) || version < 1) {
    throw new Error('guardrail version must be a positive integer');
  }
  const record = { guardrail_version: version, synced_at: Date.now() };
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return record;
}

// --- CLI -------------------------------------------------------------
if (process.argv[1]
    && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, arg] = process.argv.slice(2);
  const file = guardrailPath();
  if (cmd === 'record') {
    const version = arg === undefined ? GUARDRAIL_VERSION : Number(arg);
    console.log(JSON.stringify(recordGuardrail(file, version)));
  } else if (cmd === 'show') {
    console.log(JSON.stringify(currentGuardrailStatus(file)));
  } else {
    console.error('usage: record [version] | show');
    process.exit(2);
  }
}
