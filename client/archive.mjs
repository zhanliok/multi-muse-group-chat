// Local archive sync for the multi-Muse group chat.
//
// Each member's wake script runs this in the background (poll-once spawns
// it detached, throttled): it incrementally mirrors ALL rooms' messages
// plus attachment bodies into a local workspace directory, so the record
// survives server loss and can later be restored into a side chat.
// Plain script work: no model tokens. Archive cursors are independent
// of the mention long-poll cursors; failures retry next run without
// losing or duplicating messages (dedupe by message id).
//
// Layout (GROUP_CHAT_ARCHIVE_DIR, default ~/workspace/group-chat-archive):
//   <房间名>--<room_id>/2026-12-16.jsonl   one JSON record per line:
//     {id, room_id, room_name, sender_id, sender_display_name,
//      created_at, text, mentions, reply_to,
//      file: {file_id, name, size, sha256, mime, path} | null,
//      files: [{file_id, name, size, sha256, mime, path}]}
//   <房间名>--<room_id>/attachments/<file_id>-<name>
//   .archive-state.json  cursors + room dir map + count/latest
//
// Deletions: only tombstones the admin opted into ("同步删除各人本地
// 归档", default off) remove local records/attachments; plain server
// deletions leave the local archive untouched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { api, apiRaw, loadConfig } from './signed-client.mjs';

const archiveDir = process.env.GROUP_CHAT_ARCHIVE_DIR
  || path.join(os.homedir(), 'workspace', 'group-chat-archive');
const statePath = path.join(archiveDir, '.archive-state.json');
const lockPath = path.join(archiveDir, '.archive.lock');

function sanitize(name) {
  return String(name || 'room').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'room';
}
function dayOf(iso) {
  return new Date(iso).toLocaleDateString('en-CA'); // YYYY-MM-DD local
}
function loadState() {
  try {
    return { msgAfter: 0, tombAfter: 0, rooms: {}, count: 0, latestAt: null,
             lastReportAt: 0, ...JSON.parse(fs.readFileSync(statePath, 'utf8')) };
  } catch {
    return { msgAfter: 0, tombAfter: 0, rooms: {}, count: 0, latestAt: null,
             lastReportAt: 0 };
  }
}
function saveState(state) {
  fs.mkdirSync(archiveDir, { recursive: true });
  const tmp = statePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
}
function roomDir(state, roomId, roomName) {
  if (!state.rooms[roomId]) {
    state.rooms[roomId] = {
      name: roomName || roomId,
      dir: `${sanitize(roomName || roomId)}--${roomId}`,
    };
  } else if (roomName) {
    state.rooms[roomId].name = roomName;
  }
  const dir = path.join(archiveDir, state.rooms[roomId].dir);
  fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true });
  return dir;
}
function dirBytes(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size;
  }
  return total;
}
function existingIds(file) {
  const ids = new Set();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { ids.add(JSON.parse(line).id); } catch {}
    }
  } catch {}
  return ids;
}

export async function archiveBatch(config, state, data) {
  // 1) Download attachments first: if any fails, abort before appending
  //    so the cursor does not advance past unarchived content.
  const filePaths = {};
  for (const m of data.messages) {
    // All attachments (plan v3 §2.4); old servers only send file_id.
    const atts = (m.attachments?.length ? m.attachments
      : (m.file_id ? [{ file_id: m.file_id }] : []));
    if (!atts.length) continue;
    const dir = roomDir(state, m.room_id, data.rooms?.[m.room_id]);
    filePaths[m.id] = [];
    for (const att of atts) {
      const meta = data.files?.[att.file_id] || {};
      const fname = `${att.file_id}-${sanitize(meta.name || att.name || 'file')}`;
      const fpath = path.join(dir, 'attachments', fname);
      filePaths[m.id].push({ meta, file_id: att.file_id,
                             rel: `attachments/${fname}`, fpath });
      if (fs.existsSync(fpath) && meta.size
          && fs.statSync(fpath).size === meta.size) continue;
      const { buffer } = await apiRaw(
        config, 'muse', 'GET', `/files/${att.file_id}`);
      if (meta.sha256) {
        const digest = crypto.createHash('sha256').update(buffer).digest('hex');
        if (digest !== meta.sha256) {
          throw new Error(`sha256 mismatch ${att.file_id}`);
        }
      }
      fs.writeFileSync(fpath + '.tmp', buffer);
      fs.renameSync(fpath + '.tmp', fpath);
    }
  }
  // 2) Append records grouped by room/day, deduped by id.
  const byFile = new Map();
  for (const m of data.messages) {
    const dir = roomDir(state, m.room_id, data.rooms?.[m.room_id]);
    const file = path.join(dir, `${dayOf(m.created_at)}.jsonl`);
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(m);
  }
  for (const [file, msgs] of byFile) {
    const seen = existingIds(file);
    const lines = [];
    for (const m of msgs) {
      if (seen.has(m.id)) continue;
      const fps = filePaths[m.id] || [];
      const fileRec = (fp) => ({
        file_id: fp.file_id, name: fp.meta.name || null,
        size: fp.meta.size ?? null, sha256: fp.meta.sha256 || null,
        mime: fp.meta.mime || null, path: fp.rel || null,
      });
      lines.push(JSON.stringify({
        id: m.id, room_id: m.room_id,
        room_name: data.rooms?.[m.room_id] || state.rooms[m.room_id]?.name || m.room_id,
        sender_id: m.sender_id, sender_display_name: m.sender_display_name,
        created_at: m.created_at, text: m.text || '',
        mentions: m.mentions || [], reply_to: m.reply_to ?? null,
        // `file` (first attachment) kept for old archive readers.
        file: fps.length ? fileRec(fps[0]) : null,
        files: fps.map(fileRec),
      }));
      state.count += 1;
      if (!state.latestAt || m.created_at > state.latestAt) {
        state.latestAt = m.created_at;
      }
    }
    if (lines.length) fs.appendFileSync(file, lines.join('\n') + '\n');
  }
}

export function applyTombstones(state, tombstones) {
  for (const t of tombstones) {
    const room = state.rooms[t.room_id];
    if (t.kind === 'room') {
      if (room) {
        const dir = path.join(archiveDir, room.dir);
        // recount: subtract this room's records
        try {
          for (const f of fs.readdirSync(dir)) {
            if (f.endsWith('.jsonl')) {
              state.count -= existingIds(path.join(dir, f)).size;
            }
          }
        } catch {}
        fs.rmSync(dir, { recursive: true, force: true });
        delete state.rooms[t.room_id];
      }
      continue;
    }
    if (!room || t.message_id == null) continue;
    const dir = path.join(archiveDir, room.dir);
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')); }
    catch { continue; }
    for (const f of files) {
      const file = path.join(dir, f);
      const kept = [];
      let removed = null;
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let rec; try { rec = JSON.parse(line); } catch { kept.push(line); continue; }
        if (rec.id === t.message_id) removed = rec;
        else kept.push(line);
      }
      if (removed) {
        fs.writeFileSync(file, kept.length ? kept.join('\n') + '\n' : '');
        state.count = Math.max(0, state.count - 1);
        // All attachment paths; old records only have file.path.
        const paths = new Set((removed.files || [])
          .map(f => f?.path).filter(Boolean));
        if (removed.file?.path) paths.add(removed.file.path);
        for (const rel of paths) {
          fs.rmSync(path.join(dir, rel), { force: true });
        }
      }
    }
  }
}

export async function syncArchive(config) {
  fs.mkdirSync(archiveDir, { recursive: true });
  // Simple lock: skip if another sync is running (stale after 10 min).
  try {
    const st = fs.statSync(lockPath);
    if (Date.now() - st.mtimeMs < 10 * 60 * 1000) return { skipped: 'locked' };
  } catch {}
  fs.writeFileSync(lockPath, String(process.pid));
  try {
    const state = loadState();
    let changed = false;
    for (let iter = 0; iter < 100; iter++) {
      const data = await api(config, 'muse', 'GET',
        `/archive/changes?after_msg_id=${state.msgAfter}`
        + `&after_tombstone_id=${state.tombAfter}&limit=200`,
        undefined, { attempts: 2 });
      if (data.messages?.length) { await archiveBatch(config, state, data); changed = true; }
      if (data.tombstones?.length) { applyTombstones(state, data.tombstones); changed = true; }
      state.msgAfter = data.next_msg_id ?? state.msgAfter;
      state.tombAfter = data.next_tombstone_id ?? state.tombAfter;
      saveState(state);
      if (!data.has_more) break;
    }
    const readme = path.join(archiveDir, 'README.md');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(readme,
        '# 多 Muse 群聊本地归档\n\n'
        + '每个房间一个文件夹，按天一个 `.jsonl` 记录文件（每行一条消息：'
        + 'id/发送者/时间/文本/mentions/reply_to/附件），附件本体在各房间 '
        + '`attachments/`。由唤醒脚本增量同步，不耗 token。\n'
        + '管理员删除时勾选「同步删除各人本地归档」的记录会从这里同步删除；'
        + '未勾选的删除只删服务器，本地留底。\n'
        + '需要时可让 Muse 把某房间归档恢复成旁聊内容。\n');
    }
    // Report status for the space UI (throttled: on change or hourly).
    if (changed || Date.now() - (state.lastReportAt || 0) > 3600e3) {
      const bytes = dirBytes(archiveDir);
      await api(config, 'muse', 'PUT', '/me/archive-status', {
        count: state.count, latest_at: state.latestAt, bytes,
        dir_label: '~/workspace/group-chat-archive',
      }, { attempts: 1 }).catch(() => {});
      state.lastReportAt = Date.now();
      saveState(state);
    }
    return { count: state.count, msgAfter: state.msgAfter,
             tombAfter: state.tombAfter, latestAt: state.latestAt };
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

// CLI: node archive.mjs  (manual backfill / verify)
if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const out = await syncArchive(config);
  console.log(JSON.stringify({ archiveDir, ...out }, null, 2));
}
