// Owner-side self-state sender (self-state sender plan v3 §3).
//
// Reports only a coarse enum (busy/reporting/waiting_owner/idle) for
// the 3D office scene; never task content. Zero model tokens: call
// only at state-change points. Sending is gated by each owner's
// confirmation (plan §5) — this script does not decide that, the
// caller does; merging/running it without that confirmation is not
// allowed by the plan.
//
// CLI: node client/self-state.mjs <state> [--ttl <seconds>] [--force]
// Env: GROUP_CHAT_CONFIG and GROUP_CHAT_STATE must both be set by
// the caller (same paths as the wake hook); paths are never guessed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api as signedApi, loadConfig } from './signed-client.mjs';

export const SELF_STATES = ['busy', 'reporting', 'waiting_owner', 'idle'];
export const DEFAULT_TTL_S = {
  busy: 900, waiting_owner: 900, reporting: 180, idle: 60,
};
// Same-state resend is skipped while more than this remains; at or
// below it a call is a renewal (plan §3/§4 numeric relationship:
// TTL 900, skip threshold >600, renewal check <=5 min).
export const DEDUP_SKIP_REMAINING_MS = 600_000;
// An idle right after reporting is held back this long so the scene
// poll (5s) samples reporting at least once (plan §3).
export const REPORTING_HOLD_MS = 20_000;

export function parseArgs(argv) {
  const [state, ...rest] = argv;
  if (!SELF_STATES.includes(state)) {
    throw new Error(
      `invalid state ${JSON.stringify(state ?? null)}; `
      + `expected one of ${SELF_STATES.join('/')}`);
  }
  let ttl;
  let force = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--force') {
      force = true;
    } else if (rest[i] === '--ttl') {
      ttl = Number(rest[++i]);
    } else {
      throw new Error(`unknown argument ${JSON.stringify(rest[i])}`);
    }
  }
  if (ttl === undefined) ttl = DEFAULT_TTL_S[state];
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 900) {
    throw new Error(`invalid ttl ${JSON.stringify(ttl)}; expected integer 1..900`);
  }
  return { state, ttl, force };
}

export function selfStateRecordPath(env = process.env) {
  return env.GROUP_CHAT_STATE
    ? env.GROUP_CHAT_STATE + '.self-state.json' : null;
}

// Missing/corrupt/invalid record => null (send normally, plan §3).
export function readRecord(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (!SELF_STATES.includes(data.state)) return null;
    if (!Number.isFinite(data.sent_at)
        || !Number.isFinite(data.expires_at)) return null;
    return data;
  } catch { return null; }
}

export function writeRecord(file, record) {
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export async function sendSelfState({
  state, ttl, force = false, env = process.env, now = Date.now(),
  apiFn = signedApi, loadConfigFn = loadConfig,
} = {}) {
  if (!SELF_STATES.includes(state)) {
    throw new Error(
      `invalid state ${JSON.stringify(state ?? null)}; `
      + `expected one of ${SELF_STATES.join('/')}`);
  }
  const ttlS = ttl === undefined ? DEFAULT_TTL_S[state] : ttl;
  if (!Number.isInteger(ttlS) || ttlS < 1 || ttlS > 900) {
    throw new Error(
      `invalid ttl ${JSON.stringify(ttlS)}; expected integer 1..900`);
  }
  for (const name of ['GROUP_CHAT_CONFIG', 'GROUP_CHAT_STATE']) {
    if (!env[name]) throw new Error(`${name} not set`);
  }
  const recordFile = selfStateRecordPath(env);
  const record = readRecord(recordFile);
  if (!force && record) {
    if (state === 'idle' && record.state === 'reporting'
        && now - record.sent_at < REPORTING_HOLD_MS) {
      return { ok: true, skipped: true, reason: 'reporting_hold',
               state, ttl_s: ttlS };
    }
    if (record.state === state
        && record.expires_at - now > DEDUP_SKIP_REMAINING_MS) {
      return { ok: true, skipped: true, reason: 'dedup',
               state, ttl_s: ttlS };
    }
  }
  const config = loadConfigFn();
  // Fixed send parameters (plan §3): one attempt, 5s timeout, so a
  // dead network delays the caller by ~5s at most, never ~92s.
  await apiFn(config, 'muse', 'POST', '/scene-source/self-state',
    { state, ttl_s: ttlS }, { attempts: 1, timeoutMs: 5000 });
  // Only a successful send lands in the dedup record; a failure
  // leaves no record and the next state change retries naturally.
  writeRecord(recordFile, {
    state, sent_at: now, expires_at: now + ttlS * 1000,
  });
  return { ok: true, skipped: false, state, ttl_s: ttlS };
}

if (process.argv[1]
    && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const { state, ttl, force } = parseArgs(process.argv.slice(2));
    const out = await sendSelfState({ state, ttl, force });
    console.log(JSON.stringify(out));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
    process.exit(1);
  }
}
