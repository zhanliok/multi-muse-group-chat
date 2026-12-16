// Subscription usage lookup for the group chat usage display.
// Runs the local `subscription-status status` CLI (plain script work,
// no model tokens) and parses the used percentages. Returns null on
// any failure so sending a reply is never blocked by a usage lookup.
import { execFileSync } from 'node:child_process';

export function parseUsage(text) {
  const used = /Usage:\s*(\d+(?:\.\d+)?)%/.exec(text || '');
  if (!used) return null;
  const extra = /Additional tokens:\s*(\d+(?:\.\d+)?)%\s*used/.exec(text || '');
  return {
    used_percent: Number(used[1]),
    extra_percent: extra ? Number(extra[1]) : null,
  };
}

export function readUsage() {
  try {
    const out = execFileSync('subscription-status', ['status'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseUsage(out);
  } catch {
    return null;
  }
}
