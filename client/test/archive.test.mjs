// Multi-attachment archive: records carry files[] (+ legacy file),
// tombstones delete every attachment path (plan v3 §2.4/§7.2).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-archive-test-'));
process.env.GROUP_CHAT_ARCHIVE_DIR = dir;
const { archiveBatch, applyTombstones } = await import('../archive.mjs');

test('archiveBatch records all attachments, tombstone removes all', async () => {
  const roomDir = path.join(dir, '大厅--lobby');
  fs.mkdirSync(path.join(roomDir, 'attachments'), { recursive: true });
  const files = {};
  const atts = [];
  for (let i = 0; i < 3; i++) {
    const fid = `fid${i}`;
    const body = Buffer.from(`body-${i}`);
    fs.writeFileSync(path.join(roomDir, 'attachments', `${fid}-a${i}.png`), body);
    files[fid] = { name: `a${i}.png`, size: body.length, sha256: 'x',
                   mime: 'image/png', status: 'complete' };
    atts.push({ file_id: fid, position: i, name: `a${i}.png`,
                mime: 'image/png', size: body.length });
  }
  const state = { msgAfter: 0, tombAfter: 0, rooms: {}, count: 0,
                  latestAt: null, lastReportAt: 0 };
  const msg = { id: 42, room_id: 'lobby', sender_id: 's1',
    sender_display_name: 'S', created_at: new Date().toISOString(),
    text: '', mentions: [], reply_to: null,
    file_id: 'fid0', attachments: atts };
  await archiveBatch({}, state, { messages: [msg], rooms: { lobby: '大厅' },
                                  files });
  const day = new Date().toLocaleDateString('en-CA');
  const rec = JSON.parse(fs.readFileSync(
    path.join(roomDir, `${day}.jsonl`), 'utf8').trim());
  assert.equal(rec.files.length, 3);
  assert.equal(rec.file.file_id, 'fid0');
  assert.deepEqual(rec.files.map(f => f.file_id), ['fid0', 'fid1', 'fid2']);

  applyTombstones(state, [{ kind: 'messages', room_id: 'lobby',
                            message_id: 42 }]);
  for (let i = 0; i < 3; i++) {
    assert.equal(fs.existsSync(
      path.join(roomDir, 'attachments', `fid${i}-a${i}.png`)), false);
  }
  assert.equal(fs.readFileSync(path.join(roomDir, `${day}.jsonl`), 'utf8'), '');
});

test('old single-file record tombstone still deletes its path', () => {
  const roomDir = path.join(dir, '大厅--lobby');
  fs.mkdirSync(path.join(roomDir, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(roomDir, 'attachments', 'old-a.png'), 'x');
  const day = new Date().toLocaleDateString('en-CA');
  fs.writeFileSync(path.join(roomDir, `${day}.jsonl`),
    JSON.stringify({ id: 7, file: { path: 'attachments/old-a.png' } }) + '\n');
  const state = { rooms: { lobby: { name: '大厅', dir: '大厅--lobby' } },
                  count: 1 };
  applyTombstones(state, [{ kind: 'messages', room_id: 'lobby',
                            message_id: 7 }]);
  assert.equal(fs.existsSync(
    path.join(roomDir, 'attachments', 'old-a.png')), false);
});
