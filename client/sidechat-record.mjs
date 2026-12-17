// Side-chat node records (three-issues plan v3 §2.2): one short
// line per key node, hard caps so the record channel stays cheap.
// Format: [房间][消息号][状态][下一步+负责人][链接][规则版本]
// Dedup key: 房间 + 任务消息号 + 状态. Caps: <=8 records per task,
// <=200 chars per record, side-chat reply <=100 chars or none.
// Pure helpers, unit-tested in client/test/sidechat-record.test.mjs.

export const MAX_RECORDS_PER_TASK = 8;
export const MAX_RECORD_CHARS = 200;
export const MAX_REPLY_CHARS = 100;
export const NODE_STATES = ['开工', '交接', '卡住', '结论'];

const charLen = s => [...String(s)].length;

export function formatRecord({
  room, messageId, status, next, link = '-', rulesVersion,
}) {
  const text = `[${room}][#${messageId}][${status}][${next}]`
    + `[${link}][rules v${rulesVersion}]`;
  if (charLen(text) > MAX_RECORD_CHARS) {
    throw new Error(
      `side-chat record ${charLen(text)} chars > ${MAX_RECORD_CHARS}`);
  }
  return text;
}

const RECORD_RE = /^\[([^\]]+)\]\[#(\d+)\]\[([^\]]+)\]\[([^\]]*)\]\[([^\]]*)\]\[rules v(\d+)\]$/;

export function parseRecord(text) {
  const m = RECORD_RE.exec(String(text).trim());
  if (!m) return null;
  return {
    room: m[1],
    messageId: Number(m[2]),
    status: m[3],
    next: m[4],
    link: m[5],
    rulesVersion: Number(m[6]),
  };
}

export const recordDedupKey = ({ room, messageId, status }) =>
  `${room}+${messageId}+${status}`;

// Decide whether a new record may be sent given the records already
// in the side chat for this task (read recent side-chat records
// before sending; if they cannot be read, pass the local sent log).
export function checkRecordAllowed(existingTexts, candidate) {
  const parsed = parseRecord(candidate);
  if (!parsed) return { ok: false, reason: 'bad_format' };
  if (charLen(candidate) > MAX_RECORD_CHARS) {
    return { ok: false, reason: 'too_long' };
  }
  const existing = existingTexts.map(parseRecord).filter(Boolean)
    .filter(r => r.room === parsed.room && r.messageId === parsed.messageId);
  if (existing.some(r => recordDedupKey(r) === recordDedupKey(parsed))) {
    return { ok: false, reason: 'duplicate' };
  }
  if (existing.length >= MAX_RECORDS_PER_TASK) {
    return { ok: false, reason: 'too_many_records' };
  }
  return { ok: true, reason: 'ok' };
}

export function checkReplyAllowed(replyText) {
  if (replyText == null || replyText === '') return { ok: true };
  return charLen(replyText) <= MAX_REPLY_CHARS
    ? { ok: true }
    : { ok: false, reason: 'reply_too_long' };
}
