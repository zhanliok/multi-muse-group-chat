// Open-task registry + stuck check (three-issues plan v3 §6).
//
// poll-once scans this registry at the start of every cycle, so a
// silent stall is detected even when nobody is @-mentioned. The
// registry lives next to the state file (state.json.stuck-watch.json),
// local only, never in the repo or on the server.
//
// Single trigger owner (review suggestion): every row names ONE
// trigger_owner identity; only that machine's poll-once may fire the
// stuck_alert. Other copies of the same task are record-only, so the
// same stall never produces one reminder per machine. Default
// trigger owner is the node SENDER: the sender registering its own
// handoff defaults trigger to itself (the registrar); a receiver
// registering a copy passes --trigger <sender identity>. Never
// default to the next owner: if the next owner's machine is down
// (the typical silent stall) nobody would alert.
//
// CLI (for the wake agent registering nodes it sends/receives):
//   node stuck-watch.mjs register --room R --task 101 --node 交接 \
//     --owner <next-owner-identity> [--trigger <identity>] [--at <ms>]
//   node stuck-watch.mjs update   --room R --task 101 --node 结论 [--at <ms>]
//   node stuck-watch.mjs close    --room R --task 101
//   node stuck-watch.mjs list
// Registry path: GROUP_CHAT_STUCK_WATCH, else GROUP_CHAT_STATE +
// '.stuck-watch.json'.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_STUCK_THRESHOLD_MS = 30 * 60 * 1000;

export function stuckWatchPath() {
  if (process.env.GROUP_CHAT_STUCK_WATCH) {
    return process.env.GROUP_CHAT_STUCK_WATCH;
  }
  const state = process.env.GROUP_CHAT_STATE;
  return state ? state + '.stuck-watch.json' : null;
}

export function stuckThresholdMs() {
  const raw = Number(process.env.GROUP_CHAT_STUCK_THRESHOLD_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STUCK_THRESHOLD_MS;
}

export function loadRegistry(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { tasks: Array.isArray(data.tasks) ? data.tasks : [] };
  } catch { return { tasks: [] }; }
}

export function saveRegistry(file, registry) {
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(registry), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export const taskDedupKey = row =>
  `${row.room_id}+${row.task_message_id}+${row.node}`;

// Register or refresh one open task. A newer node updates
// last_node_at and clears reminded; trigger_owner is only set on
// first registration so later copies cannot steal the trigger role.
export function registerTask(registry, {
  roomId, taskMessageId, node, nextOwnerId, triggerOwnerId,
  registrarId, now = Date.now(),
}) {
  // Conclusion node closes the row (plan §6), whoever registers it:
  // sender or a monitoring copy that received the conclusion.
  if (node === '结论') {
    const closed = closeTask(registry, { roomId, taskMessageId });
    return { closed, room_id: roomId,
             task_message_id: taskMessageId, node };
  }
  let row = registry.tasks.find(
    t => t.room_id === roomId && t.task_message_id === taskMessageId);
  if (!row) {
    row = {
      room_id: roomId,
      task_message_id: taskMessageId,
      node,
      next_owner_id: nextOwnerId,
      trigger_owner_id: triggerOwnerId || registrarId || null,
      last_node_at: now,
      reminded: false,
    };
    registry.tasks.push(row);
  } else {
    row.node = node;
    if (nextOwnerId) row.next_owner_id = nextOwnerId;
    row.last_node_at = now;
    row.reminded = false;
  }
  return row;
}

export function closeTask(registry, { roomId, taskMessageId }) {
  const before = registry.tasks.length;
  registry.tasks = registry.tasks.filter(
    t => !(t.room_id === roomId && t.task_message_id === taskMessageId));
  return registry.tasks.length !== before;
}

// Find rows past the threshold that THIS machine must alert on.
// Marks reminded=true in the returned registry; the caller MUST
// persist before delivering the wake (plan §6: reminded 落盘 first,
// so a crash/redelivery cannot double-alert). Rows whose
// trigger_owner is another identity are record-only here.
export function checkStuck(registry, {
  now = Date.now(),
  thresholdMs = DEFAULT_STUCK_THRESHOLD_MS,
  selfIdentityId,
} = {}) {
  const alerts = [];
  for (const row of registry.tasks) {
    if (row.reminded) continue;
    if (selfIdentityId && row.trigger_owner_id !== selfIdentityId) continue;
    const waitedMs = now - row.last_node_at;
    if (waitedMs > thresholdMs) {
      row.reminded = true;
      alerts.push({
        type: 'stuck_alert',
        room_id: row.room_id,
        task_message_id: row.task_message_id,
        node: row.node,
        next_owner_id: row.next_owner_id,
        trigger_owner_id: row.trigger_owner_id,
        last_node_at: row.last_node_at,
        waited_ms: waitedMs,
        dedup_key: taskDedupKey(row),
      });
    }
  }
  return alerts;
}

// --- CLI -------------------------------------------------------------
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    out[argv[i].replace(/^--/, '')] = argv[i + 1];
  }
  return out;
}

if (process.argv[1]
    && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const file = stuckWatchPath();
  if (!file) {
    console.error('set GROUP_CHAT_STATE or GROUP_CHAT_STUCK_WATCH');
    process.exit(2);
  }
  const registry = loadRegistry(file);
  const now = args.at ? Number(args.at) : Date.now();
  if (cmd === 'register' || cmd === 'update') {
    // Default trigger = registrar = this machine's Muse identity
    // from GROUP_CHAT_CONFIG; receivers pass --trigger <sender>.
    let registrarId = args.registrar;
    if (!registrarId && process.env.GROUP_CHAT_CONFIG) {
      try {
        registrarId = JSON.parse(fs.readFileSync(
          process.env.GROUP_CHAT_CONFIG, 'utf8'))?.identities?.muse?.id;
      } catch { /* fall through to the explicit error below */ }
    }
    if (args.node !== '结论' && !args.trigger && !registrarId) {
      console.error('register needs --trigger <sender identity> or '
        + 'GROUP_CHAT_CONFIG with identities.muse.id');
      process.exit(2);
    }
    const row = registerTask(registry, {
      roomId: args.room,
      taskMessageId: Number(args.task),
      node: args.node,
      nextOwnerId: args.owner,
      triggerOwnerId: args.trigger,
      registrarId,
      now,
    });
    saveRegistry(file, registry);
    console.log(JSON.stringify(row));
  } else if (cmd === 'close') {
    const closed = closeTask(registry, {
      roomId: args.room, taskMessageId: Number(args.task),
    });
    saveRegistry(file, registry);
    console.log(JSON.stringify({ closed }));
  } else if (cmd === 'list') {
    console.log(JSON.stringify(registry.tasks));
  } else {
    console.error('usage: register|update|close|list --room R --task N'
      + ' [--node 节点 --owner ID --trigger ID --at MS]');
    process.exit(2);
  }
}
