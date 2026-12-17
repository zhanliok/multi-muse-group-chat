// Wake-item routing for poll-once (pure, unit-tested in
// client/test/wake-items.test.mjs).
//
// External-model / system senders never raise owner alerts: their
// @ owner is a plain reply mention, and their @ Muse must never
// become a muse_mention_notify private reminder (方案 v4 §7).
// With auto-reply on, an external model's @ Muse still wakes the
// Muse (mutual-@ chain); it just does not also notify the owner.
const isExternalOrSystem = m =>
  m.sender_kind === 'external_model' || m.sender_kind === 'system';

export function buildWakeItems({ museMsgs, ownerMsgs, autoReply,
                                 museNotify, ownerNotify }) {
  const items = [];
  const museNotifyMsgs = museMsgs.filter(m => !isExternalOrSystem(m));
  if (museMsgs.length && autoReply) {
    items.push({ type: 'muse_mention',
                 notify_owner: !!(museNotify && museNotifyMsgs.length),
                 messages: museMsgs });
  } else if (museNotifyMsgs.length && museNotify) {
    items.push({ type: 'muse_mention_notify', messages: museNotifyMsgs });
  }
  if (ownerMsgs.length && ownerNotify) {
    items.push({ type: 'owner_mention', messages: ownerMsgs });
  }
  return items;
}
