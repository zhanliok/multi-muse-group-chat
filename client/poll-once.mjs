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

function poll(who, after, signal) {
  const path = `/events?after_id=${after}&timeout=${dry ? 0 : 20}&scope=mentions`;
  return api(config, who, 'GET', path, undefined, { timeoutMs: 35000, attempts: 1, signal })
    .then(ev => ({ who, ev }));
}

try {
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
    const hasMsgs = (first.ev.messages || []).length > 0;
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
  // Server-side per-member switches (same member either identity).
  const settings = museEv?.settings || ownerEv?.settings || null;
  const autoReply = settings ? !!settings.auto_reply : state.autoReply;
  const ownerNotify = settings ? !!settings.owner_mention_notify : false;
  const museNotify = settings ? !!settings.muse_mention_notify : false;
  if (settings) { state.autoReply = autoReply; state.ownerMentionNotify = ownerNotify; state.settings = settings; }
  const museMsgs = (museEv?.messages || []).filter(m => m.sender_id !== config.identities.muse.id);
  const ownerMsgs = (ownerEv?.messages || []).filter(m => m.sender_id !== config.identities.owner.id);
  if (!dry) {
    if (museEv) state.museAfter = museEv.next_after_id ?? state.museAfter;
    if (ownerEv) state.ownerAfter = ownerEv.next_after_id ?? state.ownerAfter;
    fs.mkdirSync(new URL('.', `file://${statePath}`).pathname, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state));
  }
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
  const items = [];
  // @Muse notify coexists with auto-reply in ONE wake: autoReply on ->
  // muse_mention item carries notify_owner flag; autoReply off but
  // notify on -> muse_mention_notify (remind only, no group reply);
  // both off -> muse_mention_paused only if... no: stay silent below.
  if (museMsgs.length && autoReply) items.push({ type: 'muse_mention', notify_owner: museNotify, messages: museMsgs });
  else if (museMsgs.length && museNotify) items.push({ type: 'muse_mention_notify', messages: museMsgs });
  // @owner private reminder is opt-in (default off): when off, do not
  // wake; the owner cursor above already advanced so nothing piles up.
  if (ownerMsgs.length && ownerNotify) items.push({ type: 'owner_mention', messages: ownerMsgs });
  if (!items.length) {
    console.log(JSON.stringify({ decision: 'silent', reason: 'no mentions' }));
  } else {
    // enrich with personas + summary per room (parallel, trimmed context)
    for (const item of items) {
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
    console.log(JSON.stringify({ decision: 'wake', reason: 'group chat mention', payload: { items, settings: settings || state.settings || null } }));
  }
} catch (e) {
  console.log(JSON.stringify({ decision: 'silent', reason: `poll error: ${String(e.message || e).slice(0, 200)}` }));
}
