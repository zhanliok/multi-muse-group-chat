// Diagnostic pack builder (plan lightweight v2 §3).
// Data comes only from the server whitelist endpoint GET /diagnostics;
// this script assembles + previews deterministically (zero model
// tokens). Default is preview-only: sending to a room requires the
// explicit --admin-confirmed flag (admin confirmation before send;
// preview text is exactly what gets sent). Pack cap 8KB.
import { api, loadConfig } from './signed-client.mjs';

export const PACK_MAX_BYTES = 8 * 1024;
const WHITELIST = ['software_version', 'bundle_version', 'rules_version',
  'ledger_enabled', 'events'];

export function buildPack(data) {
  const clean = {};
  for (const k of WHITELIST) if (k in data) clean[k] = data[k];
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

async function main() {
  const args = process.argv.slice(2);
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const room = get('--room');
  const send = args.includes('--send');
  if (send && !args.includes('--admin-confirmed')) {
    console.error('refusing to send: admin confirmation required '
      + '(--admin-confirmed) after preview');
    process.exit(2);
  }
  const qs = new URLSearchParams();
  if (get('--error-code')) qs.set('error_code', get('--error-code'));
  if (get('--task-id')) qs.set('task_id', get('--task-id'));
  const config = loadConfig();
  const data = await api(config, 'muse', 'GET',
    '/diagnostics' + (qs.size ? `?${qs}` : ''));
  const pack = buildPack(data);
  console.log(pack);  // preview == sent text
  if (send) {
    if (!room) { console.error('--room required with --send'); process.exit(2); }
    const res = await api(config, 'muse', 'POST',
      `/rooms/${room}/messages`,
      { text: pack, mentions: [],
        client_msg_id: `diag-${Date.now()}` });
    console.error(`sent message ${res.id}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
