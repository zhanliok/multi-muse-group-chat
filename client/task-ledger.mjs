// Task-ledger client helpers (plan task-reliability v3 §5.3/§5.4/§7).
// Deterministic script behaviour only -- no model tokens: dedupe task
// events by global event_id, script-ack tasks assigned to this Muse,
// retry pending group notifications, suppress local stuck alerts for
// tasks already tracked (and advanced) in the server ledger.
import fs from 'node:fs';
import path from 'node:path';

export function pendingNotifyPath(statePath) {
  return process.env.GROUP_CHAT_PENDING_NOTIFY
    || (statePath ? statePath + '.pending-notify.json' : null);
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function loadPendingNotify(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data.pending) ? data.pending : [];
  } catch { return []; }
}

export function savePendingNotify(file, pending) {
  atomicWrite(file, JSON.stringify({ pending }));
}

// Queue a transition's notify payload BEFORE sending (plan §5.4):
// if the actor dies before the group message lands, the next
// poll-once cycle retries; the deterministic client_msg_id makes the
// server dedupe any double-send.
export function queueNotify(file, notify) {
  if (!file || !notify?.client_msg_id) return false;
  const pending = loadPendingNotify(file);
  if (pending.some(p => p.client_msg_id === notify.client_msg_id)) {
    return false;
  }
  pending.push(notify);
  savePendingNotify(file, pending);
  return true;
}

// Kinds that warrant a group notification. ack/summary/
// ack_escalation are script receipts and progress signals; posting
// them would flood the room and wake the owner on every receipt.
export const NOTIFY_KINDS = new Set([
  'created', 'submit', 'submit_fail', 'approve', 'reject', 'done',
  'cancel', 'reassign', 'split', 'block', 'unblock', 'extend',
]);

export function shouldQueueNotify(notify) {
  return !!notify?.client_msg_id
    && (notify.kind === undefined || NOTIFY_KINDS.has(notify.kind));
}

// Production wiring for plan §5.4 (review blocker 1): every
// create/transition response passes through here -- queue the
// notify payload to disk FIRST, then try to send; a failed send
// (or actor death between queue and send) leaves the pending row
// for poll-once to flush, and the deterministic client_msg_id
// dedupes any double-send server-side.
export async function handleTransitionNotify(file, result, send, warn) {
  const notify = result?.notify;
  if (!shouldQueueNotify(notify)) {
    return { queued: false, sent: 0, remaining: 0 };
  }
  if (!file) {
    // No pending-notify path (GROUP_CHAT_STATE and
    // GROUP_CHAT_PENDING_NOTIFY both unset): the notice cannot be
    // queued for retry. Warn explicitly instead of dropping it
    // silently, and still send best-effort (v0.4.7 non-blocking 2).
    const message = 'task notify not queued: set GROUP_CHAT_STATE '
      + 'or GROUP_CHAT_PENDING_NOTIFY '
      + `(client_msg_id=${notify.client_msg_id})`;
    if (warn) warn(message); else console.error(`[task-ledger] ${message}`);
    try {
      await send(notify);
      return { queued: false, sent: 1, remaining: 0, warned: true };
    } catch {
      return { queued: false, sent: 0, remaining: 1, warned: true };
    }
  }
  const queued = queueNotify(file, notify);
  const flushed = await flushPendingNotify(file, send);
  return { queued, ...flushed };
}

export async function flushPendingNotify(file, send) {
  if (!file) return { sent: 0, remaining: 0 };
  const pending = loadPendingNotify(file);
  const remaining = [];
  let sent = 0;
  for (const notify of pending) {
    try {
      await send(notify);
      sent += 1;
    } catch {
      remaining.push(notify);
    }
  }
  savePendingNotify(file, remaining);
  return { sent, remaining: remaining.length };
}

// Events this Muse should script-ack on wake: task assigned to me,
// awaiting ack (proposed, or reviewing gate ack), not yet acked.
// Deterministic client_event_id makes retries idempotent server-side.
export function ackableEvents(events, selfIdentityId) {
  return (events || []).filter(e =>
    e.owner_id === selfIdentityId
    && e.acked === false
    && (e.state === 'proposed' || e.state === 'reviewing'));
}

export function ackTransition(event) {
  return {
    action: 'ack',
    client_event_id: `ack-${event.event_id}`,
    expected_version: event.version,
  };
}

// Local stuck-watch suppression (plan §7): a stuck row whose task is
// in the server ledger (matched by ref = stuck message id) and has
// advanced past proposed is suppressed -- the ledger scanner owns it.
// Caller fail-opens (sends the local alert) when the ledger query
// fails; this helper only decides given a successful query.
export function suppressStuckAlerts(alerts, openTasks) {
  const byRef = new Map();
  for (const t of openTasks || []) {
    if (t.ref) byRef.set(String(t.ref), t);
  }
  return (alerts || []).filter(alert => {
    const task = byRef.get(String(alert.message_id ?? alert.msg_id ?? ''));
    return !(task && task.state !== 'proposed');
  });
}

// Owner-identity task events (review blocker 2): escalations and
// reminders addressed to the human (escalate_to / admin / human
// step owner) must reach the human's Muse as a reminder item --
// dropping them breaks the escalation chain at the human receiver.
// The Muse privately reminds the owner; ack_escalation is then
// executed with the owner signature on the owner's instruction
// (signed-client owner transition), which is the executable ack
// path until the UI ack button lands in phase 2.
export const OWNER_REMIND_KINDS = new Set([
  'escalation', 'escalation2', 'escalation_reminder', 'reminder',
  'blocked_reminder',
]);

export function ownerTaskWakeItems(events, ownerIdentityId) {
  const relevant = (events || []).filter(e =>
    OWNER_REMIND_KINDS.has(e.kind) || e.owner_id === ownerIdentityId);
  return taskWakeItems(relevant).map(item => ({
    ...item,
    recipient: 'owner',
    needs_ack_escalation: item.kind === 'escalation'
      || item.kind === 'escalation2'
      || item.kind === 'escalation_reminder',
  }));
}

// Compact wake items: one per task event, already <=600 chars from
// the server; merge same-task events keeping the latest.
export function taskWakeItems(events) {
  const byTask = new Map();
  for (const e of events || []) byTask.set(e.task_id, e);
  return [...byTask.values()].map(e => ({
    type: 'task_event',
    task_id: e.task_id,
    event_id: e.event_id,
    kind: e.kind,
    state: e.state,
    step: e.step,
    owner_id: e.owner_id,
    title: e.title,
    summary: e.summary || '',
    note: e.note || '',
    ref: e.ref || '',
    room_id: e.room_id,
  }));
}
