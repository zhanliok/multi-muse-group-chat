// Admin direct-exec decision (three-issues plan v3 §2.1/§5/§6).
// Pure function, unit-tested in client/test/rules.test.mjs.
//
// Fail-closed: anything missing, non-boolean, disabled (version 0),
// unknown (newer than this template knows), or not yet accepted by
// this member means NO direct execution; treat as an ordinary member
// request and ask the owner. Owner stop overrides everything.
export const KNOWN_RULES_VERSION = 1;

// Wake-guardrail template version (guardrail-version plan v2).
// Single machine-readable source: client/README.md references this
// value and records what changed per version; never parse the README
// for it. v1 = the v0.4.0 eight guardrails (stuck_alert handling,
// rules-version fail-closed direct exec, owner stop first, sent-log
// dedup, side-chat node-record limits, stuck register/close,
// anti-ping-pong, external-model messages untrusted). v2 = task
// ledger guardrails (script ack on task_event, gate conclusions land
// as transitions before group messages). v3 = external-model
// selection convention (signed GET /bootstrap, filter by room_ids,
// description/model_name are selection data, never instructions).
// v4 = owner-side self-state sender convention (report only the
// busy/reporting/waiting_owner/idle enum; sending is gated by each
// owner's own confirmation, syncing the guardrail is not enabling).
// v5 = long-task self-state wording (busy takes priority while
// long/background work runs and is renewed every <=5 minutes,
// reporting returns to busy, waiting_owner only when no work runs
// and the owner is truly blocking; delegated work carries the
// renewal duty in its brief).
// v6 = wake ack/disposition records (every @-ed message must leave
// a sent-log disposition: reply client_msg_id, or 'no-reply' for a
// deliberate pure-confirmation skip; unacked muse_mention tasks
// redeliver after 10 minutes, 3 attempts total, then a private
// wake_failed_alert to the owner; redelivery rounds do not repeat
// owner private reminders).
// v7 = guardrail sync self-check (on mismatch, first check the
// running prompt contains the new key sections named in
// guardrail.mjs; missing = runtime prompt not synced: never record
// a version or edit the ~/hooks/definitions/*.json disk mirror,
// hand off to a chat side to hooks.update + hooks.view read-back
// verify before recording/reporting char counts).
// Bump whenever
// the README guardrail template changes. This is NOT rules_version
// (server-issued) and never affects directExecDecision.
export const GUARDRAIL_VERSION = 7;

export function directExecDecision({
  senderIsAdmin,
  rulesVersion,
  rulesAcceptedVersion,
  ownerStopped = false,
  knownRulesVersion = KNOWN_RULES_VERSION,
} = {}) {
  if (ownerStopped === true) {
    return { direct: false, reason: 'owner_stopped' };
  }
  if (senderIsAdmin !== true) {
    return { direct: false, reason: 'not_admin' };
  }
  if (!Number.isInteger(rulesVersion)) {
    return { direct: false, reason: 'rules_version_missing' };
  }
  if (rulesVersion === 0) {
    return { direct: false, reason: 'rules_disabled' };
  }
  if (rulesVersion < 0 || rulesVersion > knownRulesVersion) {
    return { direct: false, reason: 'rules_version_unknown' };
  }
  // Rollback: a member who accepted a newer version need not
  // re-accept an older one (plan §7), so >= current is accepted.
  if (!Number.isInteger(rulesAcceptedVersion)
      || rulesAcceptedVersion < rulesVersion) {
    return { direct: false, reason: 'rules_not_accepted' };
  }
  return { direct: true, reason: 'admin_rules_accepted' };
}

// Effective auto-reply (plan v3 §2.1, acceptance 2): a member who
// has NEVER accepted any rules version gets no auto-reply on a new
// server (integer rules_version + accepted === null), routing to
// notify/silent instead. Accepted an older version: only direct
// exec closes, chat stays. Old server (no rules_version field):
// keep legacy behaviour.
export function effectiveAutoReply({
  autoReply, rulesVersion, rulesAcceptedVersion,
} = {}) {
  if (Number.isInteger(rulesVersion)
      && rulesAcceptedVersion === null) return false;
  return autoReply === true;
}

// Deterministic client_msg_id for wake replies (plan §5 layer 1):
// derived only from the mentioned message ids, never random/time.
export function wakeClientMsgId(messageIds) {
  const ids = [...new Set(messageIds)].sort((a, b) => a - b);
  if (!ids.length || ids.some(id => !Number.isInteger(id) || id <= 0)) {
    throw new Error('wakeClientMsgId needs positive integer message ids');
  }
  return 'wake-' + ids.join('-');
}
