// Local disposition log (three-issues plan v3 §5 layer 2,
// wake-miss fix plan §4.1): every @-ed message the wake executor
// handles must leave a record here — a sent reply records its
// client_msg_id, a deliberate no-reply (pure confirmation) records
// 'no-reply'. poll-once uses these records as ack evidence: a
// muse_mention task with no disposition record for some message
// is redelivered instead of presumed consumed. Combined with the
// deterministic client_msg_id (rules.mjs) and the server
// (sender, client_msg_id) unique dedup, a redelivered wake cannot
// post the same reply twice.
//
// CLI:
//   node sent-log.mjs check <messageId>   -> {"sent":true|false}
//   node sent-log.mjs record <messageId> [clientMsgId]
// Log path: GROUP_CHAT_SENT_LOG, else GROUP_CHAT_STATE + '.sent.json'.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Per-message disposition records consume entries faster than
// per-reply records did; 1000 keeps a 10-minute ack window from
// evicting evidence that is still being checked.
export const MAX_ENTRIES = 1000;

export function sentLogPath() {
  if (process.env.GROUP_CHAT_SENT_LOG) return process.env.GROUP_CHAT_SENT_LOG;
  const state = process.env.GROUP_CHAT_STATE;
  return state ? state + '.sent.json' : null;
}

export function loadSentLog(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { sent: Array.isArray(data.sent) ? data.sent : [] };
  } catch { return { sent: [] }; }
}

export function hasSent(log, messageId) {
  return log.sent.some(e => e.message_id === messageId);
}

// Ack-evidence alias: a record means the message was disposed of
// (replied to, or deliberately not replied to), not only sent.
export const hasDisposition = hasSent;

export function recordSent(log, messageId, clientMsgId, now = Date.now()) {
  if (!hasSent(log, messageId)) {
    log.sent.push({
      message_id: messageId, client_msg_id: clientMsgId || null, at: now,
    });
    if (log.sent.length > MAX_ENTRIES) {
      log.sent = log.sent.slice(-MAX_ENTRIES);
    }
  }
  return log;
}

export function saveSentLog(file, log) {
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(log), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

if (process.argv[1]
    && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, messageId, clientMsgId] = process.argv.slice(2);
  const file = sentLogPath();
  if (!file || !messageId) {
    console.error('usage: check|record <messageId> [clientMsgId]'
      + ' (set GROUP_CHAT_STATE or GROUP_CHAT_SENT_LOG)');
    process.exit(2);
  }
  const log = loadSentLog(file);
  if (cmd === 'check') {
    console.log(JSON.stringify({ sent: hasSent(log, Number(messageId)) }));
  } else if (cmd === 'record') {
    recordSent(log, Number(messageId), clientMsgId);
    saveSentLog(file, log);
    console.log(JSON.stringify({ recorded: Number(messageId) }));
  } else {
    console.error('usage: check|record <messageId> [clientMsgId]');
    process.exit(2);
  }
}
