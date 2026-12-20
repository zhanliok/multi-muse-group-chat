// Diagnostic pack builder (plan lightweight v2 §3).
// Data comes only from the server whitelist endpoint GET /diagnostics;
// this script assembles + previews deterministically (zero model
// tokens). Same-content guarantee: preview writes the pack to a file
// (--out), sending only ever sends that file verbatim (--send --pack
// <file> --admin-confirmed) and never re-fetches, so what the admin
// confirmed is byte-identical to what is sent. Pack cap 8KB.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { api, loadConfig } from './signed-client.mjs';
import { GUARDRAIL_VERSION } from './rules.mjs';

export const PACK_MAX_BYTES = 8 * 1024;
const WHITELIST = ['software_version', 'bundle_version', 'rules_version',
  'guardrail_version', 'ledger_enabled', 'events'];

export function buildPack(data) {
  const clean = {};
  for (const k of WHITELIST) if (k in data) clean[k] = data[k];
  // Guardrail version is local knowledge (this client's template).
  if (clean.guardrail_version === undefined) {
    clean.guardrail_version = GUARDRAIL_VERSION;
  }
  clean.events = (clean.events ?? []).slice(0, 20).map((e) => ({
    type: String(e.type ?? ''), status: e.status ?? null,
    at: e.at ?? null,
  }));
  let text = '排查信息（白名单生成）\n' + JSON.stringify(clean, null, 1);
  while (Buffer.byteLength(text) > PACK_MAX_BYTES
         && clean.events.length) {
    clean.events.pop();
    text = '排查信息（白名单生成，事件已截断）\n'
      + JSON.stringify(clean, null, 1);
  }
  return text;
}

// Deterministic id from content: retrying the same pack dedupes.
export function packClientMsgId(pack) {
  return 'diag-' + createHash('sha256').update(pack).digest('hex').slice(0, 32);
}

export function checkSendGate(args) {
  if (!args.includes('--admin-confirmed')) {
    return 'refusing to send: admin confirmation required '
      + '(--admin-confirmed) after preview';
  }
  const i = args.indexOf('--pack');
  if (i < 0 || !args[i + 1]) {
    return 'refusing to send: --pack <preview-file> required '
      + '(send only the confirmed preview, never re-fetch)';
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const config = loadConfig();
  if (args.includes('--send')) {
    const gate = checkSendGate(args);
    if (gate) { console.error(gate); process.exit(2); }
    const room = get('--room');
    if (!room) { console.error('--room required with --send'); process.exit(2); }
    const pack = readFileSync(get('--pack'), 'utf8');  // verbatim, no re-fetch
    if (Buffer.byteLength(pack) > PACK_MAX_BYTES) {
      console.error('pack file over 8KB cap'); process.exit(2);
    }
    const res = await api(config, 'muse', 'POST',
      `/rooms/${room}/messages`,
      { text: pack, mentions: [], client_msg_id: packClientMsgId(pack) });
    console.error(`sent message ${res.id}`);
    return;
  }
  const qs = new URLSearchParams();
  if (get('--error-code')) qs.set('error_code', get('--error-code'));
  if (get('--task-id')) qs.set('task_id', get('--task-id'));
  const data = await api(config, 'muse', 'GET',
    '/diagnostics' + (qs.size ? `?${qs}` : ''));
  const pack = buildPack(data);
  console.log(pack);  // preview
  if (get('--out')) {
    writeFileSync(get('--out'), pack);
    console.error(`preview written to ${get('--out')}; after admin `
      + `confirmation send with: --send --pack ${get('--out')} `
      + '--admin-confirmed --room <room>');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
