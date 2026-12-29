// Wake-guardrail version sync (guardrail-version plan v2).
//
// The guardrail template lives in client/README.md; its version is
// the GUARDRAIL_VERSION constant in rules.mjs (single source, never
// parsed from the README). Each machine records which template
// version its own wake hook prompt has been synced to, in a small
// local file next to the state file:
//   GROUP_CHAT_GUARDRAIL, else GROUP_CHAT_STATE + '.guardrail.json'
// Content: {"guardrail_version": <int>, "synced_at": <ms>,
//   "prompt_chars": <int, optional self-reported trace only>}.
//
// poll-once only READS this record and rides the comparison along in
// every wake payload as payload.guardrail = {template, local,
// mismatch, local_state, notice}. A mismatch never triggers a wake
// by itself; it is surfaced with the next wake. Only the sync step
// (docs/UPDATE.md checklist, after the hook prompt is updated)
// writes the record, via this file's CLI:
//   node guardrail.mjs record [version] [--prompt-chars <chars>]
//     (version default: template version; prompt_chars is the
//     self-reported prompt length read back via hooks.view after
//     syncing -- a trace for later reconciliation, NOT verification
//     evidence: this script cannot see the runtime prompt)
//   node guardrail.mjs show
// Nothing here edits the hook or self-updates anything.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUARDRAIL_VERSION } from './rules.mjs';

// Key template sections named in the mismatch notice so a worker on
// an old prompt can self-check whether the runtime prompt actually
// contains the new guardrail. Update this list in the same change
// that bumps GUARDRAIL_VERSION / edits the README template.
export const GUARDRAIL_KEY_SECTIONS = [
  '护栏自检（护栏 v7）',
  '每条被 @ 必记处置（护栏 v6）',
  'wake_failed_alert（护栏 v6）',
  '主人侧状态自报（护栏 v5）',
];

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
    + '先自检：本唤醒指令是否含新版关键段'
    + `（${GUARDRAIL_KEY_SECTIONS.join('、')}）？`
    + '不含 = 运行时正式版 prompt 未同步：禁止 record 写本地'
    + '记录冒充同步，禁止改 ~/hooks/definitions/*.json 磁盘'
    + '镜像文件（会被运行时还原、不生效）。下一步：转旁聊/'
    + '聊天侧按 docs/UPDATE.md 清单用 hooks.update 写正式版，'
    + 'hooks.view 读回验证（字符数变化、updated_at 推进、'
    + '关键段齐全）后才跑 client 测试、才用 '
    + '`node client/guardrail.mjs record` 写本地记录，'
    + '并在群里回报软件版本+护栏版本+字符数（更新前后）'
    + '+关键段核对结果。';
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
// runtime prompt has actually been synced AND read back verified
// (hooks.view: char count / updated_at / key sections), or first
// join; never by poll-once, never as a substitute for syncing.
export function recordGuardrail(
    file, version = GUARDRAIL_VERSION, promptChars = undefined) {
  if (!file) throw new Error('set GROUP_CHAT_STATE or GROUP_CHAT_GUARDRAIL');
  if (!Number.isInteger(version) || version < 1) {
    throw new Error('guardrail version must be a positive integer');
  }
  // Optional self-reported trace only (see header): when given it
  // must be a positive integer; it never verifies the prompt.
  if (promptChars !== undefined
      && (!Number.isInteger(promptChars) || promptChars < 1)) {
    throw new Error('prompt_chars must be a positive integer');
  }
  const record = { guardrail_version: version, synced_at: Date.now() };
  if (promptChars !== undefined) record.prompt_chars = promptChars;
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return record;
}

// --- CLI -------------------------------------------------------------
if (process.argv[1]
    && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const file = guardrailPath();
  if (cmd === 'record') {
    let version = GUARDRAIL_VERSION;
    let promptChars = undefined;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--prompt-chars') {
        promptChars = Number(args[++i]);
      } else {
        version = Number(args[i]);
      }
    }
    try {
      console.log(JSON.stringify(
        recordGuardrail(file, version, promptChars)));
    } catch (err) {
      console.error(String(err.message || err));
      process.exit(2);
    }
  } else if (cmd === 'show') {
    console.log(JSON.stringify(currentGuardrailStatus(file)));
  } else {
    console.error(
      'usage: record [version] [--prompt-chars <chars>] | show');
    process.exit(2);
  }
}
