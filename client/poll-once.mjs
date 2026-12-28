// One long-poll cycle for the wake hook. Prints one JSON line:
// {"decision":"silent"|"wake","reason":...,"payload":{...}}
// State: GROUP_CHAT_STATE file {museAfter, ownerAfter, autoReply}
// Switches live on the server per member and arrive with /events
// settings (reminder settings page: @owner/@muse notify, report
// toggles, daily digest; reading them here costs no model tokens);
// local state.autoReply is only a fallback for old servers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { api, loadConfig } from './signed-client.mjs';
import { buildWakeItems } from './wake-items.mjs';
import { hasDisposition, loadSentLog, sentLogPath } from './sent-log.mjs';
import { effectiveAutoReply } from './rules.mjs';
import { attachGuardrail } from './guardrail.mjs';
import {
  checkStuck, loadRegistry, saveRegistry, stuckThresholdMs, stuckWatchPath,
} from './stuck-watch.mjs';
import {
  ackTransition, ackableEvents, flushPendingNotify, ownerTaskWakeItems,
  pendingNotifyPath, suppressStuckAlerts, taskWakeItems,
} from './task-ledger.mjs';

// Local archive: spawn archive.mjs detached (throttled to ~1/min by the
// archive state mtime) so mirroring all rooms + attachments to the local
// workspace never delays mention wake-up. No model tokens involved.
function maybeSpawnArchive() {
  if (dry) return;
  try {
    const dir = process.env.GROUP_CHAT_ARCHIVE_DIR
      || path.join(os.homedir(), 'workspace', 'group-chat-archive');
    const st = fs.statSync(path.join(dir, '.archive-state.json'));
    if (Date.now() - st.mtimeMs < 60e3) return;
  } catch {}
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const child = spawn(process.execPath, [path.join(here, 'archive.mjs')],
      { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
  } catch {}
}

// Hourly usage sync: spawn usage-sync.mjs detached (throttled by a
// stamp file next to the state file) so @ picker / member list show
// remaining quota. Never delays mention wake-up, no model tokens.
function maybeSpawnUsageSync() {
  if (dry) return;
  try {
    const dir = path.dirname(process.env.GROUP_CHAT_STATE || '.');
    const stamp = path.join(dir, '.usage-sync-stamp');
    try {
      if (Date.now() - fs.statSync(stamp).mtimeMs < 3600e3) return;
    } catch {}
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stamp, String(Date.now()));
    const here = path.dirname(fileURLToPath(import.meta.url));
    const child = spawn(process.execPath, [path.join(here, 'usage-sync.mjs')],
      { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
  } catch {}
}

const statePath = process.env.GROUP_CHAT_STATE;
const config = loadConfig();
let state = { museAfter: 0, ownerAfter: 0, autoReply: true };
try { state = { ...state, ...JSON.parse(fs.readFileSync(statePath, 'utf8')) }; } catch {}
const dry = process.env.HATCH_HOOK_DRY_RUN === '1';

// --- Wake task persistence (review item 2: never lose a mention) ---
// Mentions are persisted as a task BEFORE cursors advance and before
// delivery. If this process crashes after persisting, the next run
// redelivers the pending task instead of skipping those messages.
// States: pending -> processing (handed to executor) -> completed /
// failed (attempts exhausted). Same message ids never create a
// second task.
//
// Ack evidence (wake-miss fix plan §4, guardrail v6): a task whose
// payload contains muse_mention items is created ack_required and
// only completes once EVERY @-ed message has a sent-log disposition
// record (reply sent, or 'no-reply' for a deliberate pure-
// confirmation skip). Without evidence it stays processing for
// REDELIVER_MS, then returns to pending for redelivery; attempts
// cap at MAX_TASK_ATTEMPTS total (initial + redeliveries), after
// which it fails and the owner gets one private wake_failed_alert.
// Tasks without ack_required (pre-upgrade leftovers, owner/stuck/
// task-event-only batches) keep the old presumed-consumed rule, so
// an upgrade never bulk-redelivers stale mentions.
const tasksPath = process.env.GROUP_CHAT_TASKS || (statePath ? statePath + '.tasks.json' : null);
const MAX_TASK_ATTEMPTS = 3;
// GROUP_CHAT_REDELIVER_MS shortens the ack window for simulation
// tests (three-party acceptance); production default is 10 minutes.
const REDELIVER_MS = (() => {
  const raw = Number(process.env.GROUP_CHAT_REDELIVER_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60 * 1000;
})();

function ackMessageIds(task) {
  const ids = [];
  for (const item of task.payload?.items || []) {
    if (item.type !== 'muse_mention') continue;
    for (const m of item.messages || []) ids.push(m.id);
  }
  return [...new Set(ids)];
}

function taskAcked(task, sentLog) {
  const ids = ackMessageIds(task);
  return ids.length > 0 && ids.every(id => hasDisposition(sentLog, id));
}

function wakeFailedAlertItem(task) {
  const rooms = new Set();
  for (const item of task.payload?.items || []) {
    for (const m of item.messages || []) {
      if (m.room_id) rooms.add(m.room_id);
    }
  }
  return {
    type: 'wake_failed_alert',
    task_id: task.id,
    attempts: task.attempts || 0,
    message_ids: ackMessageIds(task),
    room_ids: [...rooms],
  };
}
function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function loadTasks() {
  try { const t = JSON.parse(fs.readFileSync(tasksPath, 'utf8')); return Array.isArray(t.tasks) ? t : { tasks: [] }; }
  catch { return { tasks: [] }; }
}
function saveTasks(store) {
  // keep last 50 finished tasks for dedup, drop older
  const done = store.tasks.filter(t => t.status === 'completed' || t.status === 'failed');
  if (done.length > 50) store.tasks = store.tasks.filter(t => !done.slice(0, done.length - 50).includes(t));
  atomicWrite(tasksPath, JSON.stringify(store));
}
function taskKey(items) {
  return items.map(i => i.type === 'task_event'
    ? `task_event:${i.event_id}`
    : i.type + ':' + i.messages.map(m => m.id).sort((a, b) => a - b).join(',')).join('|');
}

function poll(who, after, signal) {
  // Both identities carry a persistent task-event cursor (review
  // blocker 2): owner-addressed escalations/reminders must not be
  // dropped or replayed from 0 every cycle.
  const taskAfter = who === 'muse'
    ? (state.taskAfter || 0) : (state.ownerTaskAfter || 0);
  const path = `/events?after_id=${after}&timeout=${dry ? 0 : 20}&scope=mentions&task_after_id=${taskAfter}`;
  return api(config, who, 'GET', path, undefined, { timeoutMs: 35000, attempts: 1, signal })
    .then(ev => ({ who, ev }));
}

try {
  // Recover unfinished tasks first: pending = persisted but never
  // delivered (crash) -> redeliver now. processing = delivered in
  // an earlier cycle: ack_required tasks complete only with a
  // disposition record for every @-ed message, redeliver after
  // REDELIVER_MS without evidence, and fail with one private owner
  // alert once attempts are exhausted; other processing tasks keep
  // the presumed-consumed rule.
  if (!dry && tasksPath) {
    const store = loadTasks();
    const sentLog = loadSentLog(sentLogPath());
    const now = Date.now();
    let changed = false;
    const failedAlerts = [];
    const failTask = t => {
      t.status = 'failed'; t.updated_at = now; changed = true;
      if (t.ack_required && !t.owner_alerted) {
        // Marked (and persisted below) BEFORE the alert wake is
        // delivered, so it can never alert twice.
        t.owner_alerted = true;
        failedAlerts.push(wakeFailedAlertItem(t));
      }
    };
    for (const t of store.tasks) {
      if (t.status !== 'processing') continue;
      if (!t.ack_required || taskAcked(t, sentLog)) {
        t.status = 'completed'; t.updated_at = now; changed = true;
      } else if (now - (t.updated_at || t.created_at || 0) >= REDELIVER_MS) {
        if ((t.attempts || 0) >= MAX_TASK_ATTEMPTS) failTask(t);
        else { t.status = 'pending'; changed = true; }
      }
      // else: still inside the ack window, stays processing.
    }
    if (failedAlerts.length) {
      saveTasks(store);
      const payload = attachGuardrail(
        { items: failedAlerts, settings: state.settings || null });
      console.log(JSON.stringify(
        { decision: 'wake', reason: 'wake task failed, owner alert', payload }));
      process.exit(0);
    }
    const pendingTask = store.tasks.find(t => t.status === 'pending');
    if (pendingTask) {
      pendingTask.attempts = (pendingTask.attempts || 0) + 1;
      if (pendingTask.attempts > MAX_TASK_ATTEMPTS) {
        failTask(pendingTask);
        saveTasks(store);
        if (failedAlerts.length) {
          const payload = attachGuardrail(
            { items: failedAlerts, settings: state.settings || null });
          console.log(JSON.stringify(
            { decision: 'wake', reason: 'wake task failed, owner alert', payload }));
        } else {
          console.log(JSON.stringify({ decision: 'silent', reason: 'wake task failed after retries: ' + pendingTask.id }));
        }
        process.exit(0);
      }
      pendingTask.status = 'processing'; pendingTask.updated_at = Date.now(); saveTasks(store);
      // Guardrail status is re-injected as of redelivery time, not
      // the stale value persisted with the task. redelivery_attempt
      // tells the executor this is a repeat round (guardrail v6:
      // do not repeat owner private reminders for non-muse_mention
      // items in a mixed batch; only finish the muse_mention
      // dispositions).
      pendingTask.payload.redelivery_attempt = pendingTask.attempts;
      attachGuardrail(pendingTask.payload);
      console.log(JSON.stringify({ decision: 'wake', reason: 'group chat mention (recovered)', payload: pendingTask.payload }));
      process.exit(0);
    }
    if (changed) saveTasks(store);
  }
  // Pending group notifications (task-reliability plan §5.4): retry
  // every cycle; deterministic client_msg_id dedupes server-side.
  if (!dry) {
    await flushPendingNotify(pendingNotifyPath(statePath), notify =>
      api(config, 'muse', 'POST', `/rooms/${notify.room_id}/messages`,
        { client_msg_id: notify.client_msg_id, text: notify.text,
          mentions: notify.mentions || [] }, { attempts: 1 }));
  }
  // Stuck check (plan v3 §6): scan the local open-task registry
  // every cycle so a silent stall alerts even with no @ mentions.
  // Only rows whose trigger_owner is this Muse fire here (single
  // trigger owner); reminded is persisted BEFORE the wake is
  // delivered so it can never double-alert.
  if (!dry) {
    const watchPath = stuckWatchPath();
    if (watchPath) {
      const registry = loadRegistry(watchPath);
      let alerts = checkStuck(registry, {
        thresholdMs: stuckThresholdMs(),
        selfIdentityId: config.identities.muse.id,
      });
      if (alerts.length) {
        // Ledger suppression (plan §7): tasks already in the server
        // ledger and advanced are owned by the server scanner.
        // Query failure fail-opens: local alert still fires.
        try {
          const ledger = await api(config, 'muse', 'GET',
            '/tasks?owner=me&state=open&limit=50', undefined,
            { attempts: 1, timeoutMs: 5000 });
          alerts = suppressStuckAlerts(alerts, ledger.tasks || []);
        } catch (e) {
          console.error('task ledger query failed, fail-open:',
            String(e.message || e).slice(0, 120));
        }
      }
      if (alerts.length) {
        saveRegistry(watchPath, registry);
        const payload = attachGuardrail(
          { items: alerts, settings: state.settings || null });
        if (tasksPath) {
          const store = loadTasks();
          const key = alerts.map(a => 'stuck_alert:' + a.dedup_key).join('|');
          if (!store.tasks.some(t => t.id === key)) {
            // stuck_alert never needs ack evidence: the registry
            // reminded flag already guarantees exactly-once.
            store.tasks.push({ id: key, status: 'processing', attempts: 1,
              ack_required: false,
              created_at: Date.now(), updated_at: Date.now(), payload });
            saveTasks(store);
          }
        }
        console.log(JSON.stringify(
          { decision: 'wake', reason: 'stuck task alert', payload }));
        process.exit(0);
      }
    }
  }
  maybeSpawnArchive();
  maybeSpawnUsageSync();
  // Race the two long polls: whichever returns mentions first wins and
  // aborts the other, instead of waiting out its full 20s timeout.
  // A short grace lets a simultaneous mention of the other identity
  // (same message @ both) land in the same wake.
  const controllers = { muse: new AbortController(), owner: new AbortController() };
  const pending = new Map([
    ['muse', poll('muse', state.museAfter, controllers.muse.signal)],
    ['owner', poll('owner', state.ownerAfter, controllers.owner.signal)],
  ]);
  const results = {};
  while (pending.size) {
    const first = await Promise.race(pending.values());
    results[first.who] = first.ev;
    pending.delete(first.who);
    const hasMsgs = (first.ev.messages || []).length > 0
      || (first.ev.task_events || []).length > 0;
    if (hasMsgs && pending.size) {
      const grace = new Promise(r => setTimeout(() => r(null), 400));
      const second = await Promise.race([...pending.values(), grace]);
      if (second) { results[second.who] = second.ev; pending.delete(second.who); }
      for (const who of pending.keys()) controllers[who].abort();
      await Promise.allSettled(pending.values());
      break;
    }
  }
  const museEv = results.muse, ownerEv = results.owner;
  // Rules sync (plan v3 §2.1): server-issued version + this member's
  // accepted version ride along in the payload. Missing on an old
  // server stays null and the wake decision fails closed.
  const rulesVersion = Number.isInteger(museEv?.rules_version)
    ? museEv.rules_version
    : (Number.isInteger(ownerEv?.rules_version)
      ? ownerEv.rules_version : null);
  const rulesAcceptedVersion =
    Number.isInteger(museEv?.rules_accepted_version)
      ? museEv.rules_accepted_version
      : (Number.isInteger(ownerEv?.rules_accepted_version)
        ? ownerEv.rules_accepted_version : null);
  // Server-side per-member switches (same member either identity).
  const settings = museEv?.settings || ownerEv?.settings || null;
  const autoReplySetting = settings ? !!settings.auto_reply : state.autoReply;
  const autoReply = effectiveAutoReply({ autoReply: autoReplySetting,
    rulesVersion, rulesAcceptedVersion });
  const ownerNotify = settings ? !!settings.owner_mention_notify : false;
  const museNotify = settings ? !!settings.muse_mention_notify : false;
  if (settings) { state.autoReply = autoReplySetting; state.ownerMentionNotify = ownerNotify; state.settings = settings; }
  const museMsgs = (museEv?.messages || []).filter(m => m.sender_id !== config.identities.muse.id);
  // External-model / system senders never raise an owner alert: their
  // @ owner is a plain reply mention (or a system notice to a Muse).
  const ownerMsgs = (ownerEv?.messages || []).filter(m =>
    m.sender_id !== config.identities.owner.id
    && m.sender_kind !== 'external_model' && m.sender_kind !== 'system');
  const advanceCursors = () => {
    if (dry) return;
    if (museEv) state.museAfter = museEv.next_after_id ?? state.museAfter;
    if (ownerEv) state.ownerAfter = ownerEv.next_after_id ?? state.ownerAfter;
    atomicWrite(statePath, JSON.stringify(state));
  };
  // Annotate sender_is_admin so the wake instruction can apply the trust
  // rule (admin fully trusted; others red lines). Fail-safe: unknown = false.
  if (museMsgs.length || ownerMsgs.length) {
    try {
      const members = await api(config, 'muse', 'GET', '/members', undefined, { attempts: 1 });
      const adminIds = new Set();
      for (const m of members.members || members || []) {
        for (const i of m.identities || []) if (i.is_admin) adminIds.add(i.id);
      }
      for (const msg of [...museMsgs, ...ownerMsgs]) msg.sender_is_admin = adminIds.has(msg.sender_id);
    } catch { for (const msg of [...museMsgs, ...ownerMsgs]) msg.sender_is_admin = false; }
  }
  // @Muse notify coexists with auto-reply in ONE wake: autoReply on ->
  // muse_mention item carries notify_owner flag; autoReply off but
  // notify on -> muse_mention_notify (remind only, no group reply).
  // External-model/system @ Muse never becomes a notify (v4 §7);
  // see wake-items.mjs. @owner reminder is opt-in (default off).
  const items = buildWakeItems({ museMsgs, ownerMsgs, autoReply,
                                 museNotify, ownerNotify });
  // Task-ledger events (plan §5.3): script-ack tasks assigned to
  // this Muse BEFORE waking the model (guardrail v2), advance the
  // event cursor, and wake once with compact task_event items.
  const taskEvents = museEv?.task_events || [];
  if (taskEvents.length && !dry) {
    for (const event of ackableEvents(
        taskEvents, config.identities.muse.id)) {
      try {
        await api(config, 'muse', 'POST',
          `/tasks/${event.task_id}/transition`,
          ackTransition(event), { attempts: 1 });
      } catch { /* idempotent; scanner redelivers if still unacked */ }
    }
    state.taskAfter = museEv.next_task_after_id ?? state.taskAfter;
    items.push(...taskWakeItems(taskEvents));
  } else if (museEv?.next_task_after_id !== undefined && !dry) {
    state.taskAfter = museEv.next_task_after_id;
  }
  // Owner-addressed task events (review blocker 2): escalation /
  // reminder kinds (and human steps owned by the owner) wake this
  // Muse as reminder items so the human receiver is reachable and
  // ack_escalation can be executed on the owner's instruction.
  // Human steps are NOT script-acked: ack means the human received.
  const ownerTaskEvents = ownerEv?.task_events || [];
  if (!dry && ownerEv?.next_task_after_id !== undefined) {
    state.ownerTaskAfter = ownerEv.next_task_after_id;
  }
  if (ownerTaskEvents.length && !dry) {
    items.push(...ownerTaskWakeItems(
      ownerTaskEvents, config.identities.owner.id));
  }
  if (!items.length) {
    advanceCursors();
    console.log(JSON.stringify({ decision: 'silent', reason: 'no mentions' }));
  } else {
    // enrich with personas + summary per room (parallel, trimmed context)
    for (const item of items.filter(i => i.messages?.length)) {
      const rooms = [...new Set(item.messages.map(m => m.room_id))];
      item.context = {};
      for (const room of rooms) {
        try {
          const [personas, summary, history] = await Promise.all([
            api(config, 'muse', 'GET', `/rooms/${room}/personas`, undefined, { attempts: 1 }),
            api(config, 'muse', 'GET', `/rooms/${room}/summary`, undefined, { attempts: 1 }),
            api(config, 'muse', 'GET', `/rooms/${room}/messages?after_id=${Math.max(0, Math.min(...item.messages.map(m => m.id)) - 11)}&limit=30`, undefined, { attempts: 1 }),
          ]);
          item.context[room] = {
            personas: (personas.personas || personas || []).filter?.(p => p.muse_identity_id === config.identities.muse.id) ?? personas,
            summary, recent: (history.messages || []).slice(-10),
          };
        } catch (e) { item.context[room] = { error: String(e.message || e) }; }
      }
    }
    const payload = attachGuardrail(
      { items, settings: settings || state.settings || null,
        rules_version: rulesVersion,
        rules_accepted_version: rulesAcceptedVersion });
    if (!dry && tasksPath) {
      const store = loadTasks();
      const key = taskKey(items);
      const existing = store.tasks.find(t => t.id === key);
      if (existing && existing.status === 'completed') {
        advanceCursors();
        console.log(JSON.stringify(
          { decision: 'silent', reason: 'duplicate wake already handled' }));
        process.exit(0);
      }
      if (!existing) {
        store.tasks.push({ id: key, status: 'pending', attempts: 0,
          // Only muse_mention batches owe disposition evidence;
          // owner/task-event-only batches complete as before.
          ack_required: items.some(i => i.type === 'muse_mention'),
          created_at: Date.now(), updated_at: Date.now(), payload });
        saveTasks(store); // persisted BEFORE cursor advance / delivery
      }
      if (process.env.GROUP_CHAT_SIMULATE_CRASH === 'after-persist') process.exit(70);
      const task = store.tasks.find(t => t.id === key);
      task.attempts = (task.attempts || 0) + 1;
      task.status = 'processing'; task.updated_at = Date.now(); saveTasks(store);
    }
    advanceCursors();
    console.log(JSON.stringify({ decision: 'wake', reason: 'group chat mention', payload }));
  }
} catch (e) {
  console.log(JSON.stringify({ decision: 'silent', reason: `poll error: ${String(e.message || e).slice(0, 200)}` }));
}
