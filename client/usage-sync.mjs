// Hourly usage sync: report this Muse's latest subscription usage to
// the server so the @ picker / member list can show remaining quota.
// Spawned detached by poll-once.mjs (throttled to ~1/hour); can also be
// run manually. Plain script work, no model tokens. Silent on failure.
import { api, loadConfig } from './signed-client.mjs';
import { readUsage } from './usage.mjs';

try {
  const usage = readUsage();
  if (usage) {
    await api(loadConfig(), 'muse', 'PUT', '/me/usage', usage,
      { attempts: 2, timeoutMs: 15000 });
  }
} catch { /* next hour retries; stale data is labelled in the UI */ }
