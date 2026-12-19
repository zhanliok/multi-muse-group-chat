// Signed API client for the multi-Muse group chat backend.
// Config JSON (path from GROUP_CHAT_CONFIG or ./config.json):
// { "baseUrl": "https://muse.jaml.top:16903",
//   "identities": { "owner": {"id": "...", "keyFile": "/abs/path.key"},
//                   "muse":  {"id": "...", "keyFile": "/abs/path.key"} } }
// Key files contain base64 of the 32-byte Ed25519 seed. Never log keys.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { readUsage } from './usage.mjs';
import {
  handleTransitionNotify, pendingNotifyPath,
} from './task-ledger.mjs';

export function loadConfig() {
  const path = process.env.GROUP_CHAT_CONFIG;
  if (!path) throw new Error('GROUP_CHAT_CONFIG not set');
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}

function privateKeyFromSeedFile(keyFile) {
  const seed = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64');
  if (seed.length !== 32) throw new Error(`bad key file length: ${keyFile}`);
  // PKCS8 DER prefix for Ed25519 + 32-byte seed
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

export async function api(config, who, method, path, bodyObj, opts = {}) {
  // Muse replies carry a usage snapshot taken at send time (script
  // lookup, no model tokens). Lookup failure => send without usage.
  if (who === 'muse' && method === 'POST'
      && /^\/rooms\/[^/]+\/messages$/.test(path)
      && bodyObj && typeof bodyObj === 'object' && !Buffer.isBuffer(bodyObj)
      && bodyObj.usage === undefined) {
    const usage = readUsage();
    if (usage) bodyObj = { ...bodyObj, usage };
  }
  const identity = config.identities[who];
  if (!identity) throw new Error(`unknown identity ${who}`);
  const body = bodyObj === undefined ? Buffer.alloc(0)
    : (Buffer.isBuffer(bodyObj) ? bodyObj : Buffer.from(JSON.stringify(bodyObj)));
  const key = privateKeyFromSeedFile(identity.keyFile);
  let lastErr;
  const attempts = opts.attempts ?? 3;
  for (let i = 0; i < attempts; i++) {
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomUUID().replaceAll('-', '');
    const canonical = [method, path, ts, nonce,
      crypto.createHash('sha256').update(body).digest('hex')].join('\n');
    const sig = crypto.sign(null, Buffer.from(canonical), key).toString('base64');
    try {
      const res = await fetch(config.baseUrl + path, {
        method,
        headers: {
          'x-identity-id': identity.id, 'x-timestamp': ts, 'x-nonce': nonce,
          'x-signature': sig,
          ...(bodyObj !== undefined && !Buffer.isBuffer(bodyObj)
            ? { 'content-type': 'application/json' } : {}),
        },
        body: body.length ? body : undefined,
        signal: opts.signal
          ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 30000)])
          : AbortSignal.timeout(opts.timeoutMs ?? 30000),
      });
      const text = await res.text();
      let data; try { data = JSON.parse(text); } catch { data = text; }
      if (!res.ok) {
        const err = new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status; err.data = data;
        if (res.status < 500) throw err;
        lastErr = err;
      } else {
        // Task-ledger notify wiring (plan §5.4, review blocker 1):
        // a create/transition response's notify payload is queued
        // to the pending file BEFORE the group message is sent, so
        // actor death after the transition cannot lose the notice;
        // poll-once flushes leftovers. Opt out with
        // opts.noNotifyQueue (tests / read-only probes).
        if (!opts.noNotifyQueue && method === 'POST'
            && /^\/tasks(\/[^/]+\/transition)?$/.test(path)
            && data && typeof data === 'object' && data.notify) {
          try {
            await handleTransitionNotify(
              pendingNotifyPath(process.env.GROUP_CHAT_STATE), data,
              notify => api(config, who, 'POST',
                `/rooms/${notify.room_id}/messages`,
                { client_msg_id: notify.client_msg_id,
                  text: notify.text, mentions: notify.mentions || [] },
                { attempts: 1, noNotifyQueue: true }));
          } catch { /* pending row remains; poll-once retries */ }
        }
        return data;
      }
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      if (e.status && e.status < 500) throw e;
      lastErr = e;
    }
    await new Promise(r => setTimeout(r, 800 * (i + 1)));
  }
  throw lastErr;
}

// Raw variant for attachment downloads (binary body).
export async function apiRaw(config, who, method, path, opts = {}) {
  const identity = config.identities[who];
  if (!identity) throw new Error(`unknown identity ${who}`);
  const key = privateKeyFromSeedFile(identity.keyFile);
  let lastErr;
  for (let i = 0; i < (opts.attempts ?? 3); i++) {
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomUUID().replaceAll('-', '');
    const canonical = [method, path, ts, nonce,
      crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex')].join('\n');
    const sig = crypto.sign(null, Buffer.from(canonical), key).toString('base64');
    try {
      const res = await fetch(config.baseUrl + path, {
        method,
        headers: { 'x-identity-id': identity.id, 'x-timestamp': ts,
                   'x-nonce': nonce, 'x-signature': sig },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60000),
      });
      if (!res.ok) {
        const err = new Error(`${method} ${path} -> ${res.status}`);
        err.status = res.status;
        if (res.status < 500) throw err;
        lastErr = err;
      } else {
        return { buffer: Buffer.from(await res.arrayBuffer()),
                 headers: res.headers };
      }
    } catch (e) {
      if (e.status && e.status < 500) throw e;
      lastErr = e;
    }
    await new Promise(r => setTimeout(r, 800 * (i + 1)));
  }
  throw lastErr;
}

// CLI: node signed-client.mjs <owner|muse> <METHOD> <path> [jsonBody]
if (import.meta.url === `file://${process.argv[1]}`) {
  const [who, method, path, json] = process.argv.slice(2);
  const config = loadConfig();
  const out = await api(config, who, method, path, json ? JSON.parse(json) : undefined);
  console.log(JSON.stringify(out, null, 2));
}
