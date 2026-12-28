// Which backups retention keeps and which it may delete. Pure: it only decides; the caller deletes.
//
// Kept (grandfather-father-son, by UTC calendar):
//   - the newest verified backup of each of the last `daily` days, of each of the last `weekly` ISO weeks and of each of the last
//     `monthly` months;
//   - always the newest verified backup, whatever its age;
//   - every backup whose own retainUntil has not passed (manual and pre-restore backups carry a longer one);
//   - every backup that is not VERIFIED is left alone here (incomplete uploads are handled separately, as orphans).
// A verified backup is deleted only when it is outside all of those AND a newer verified backup exists, so retention can never remove the
// only verified backup, nor the latest one.
const DAY = 24 * 60 * 60 * 1000;

const dayKey = (date) => date.toISOString().slice(0, 10);
const monthKey = (date) => date.toISOString().slice(0, 7);
function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return `${d.getUTCFullYear()}-W${String(Math.ceil(((d - yearStart) / DAY + 1) / 7)).padStart(2, '0')}`;
}

/** The last `count` period keys ending with the one `now` falls in. */
function recentKeys(now, count, keyOf, step) {
  const keys = new Set();
  const cursor = new Date(now);
  while (keys.size < count) { keys.add(keyOf(cursor)); step(cursor); }
  return keys;
}

/**
 * backups: [{ backupId, createdAt (ISO), status, retainUntil (ISO) }]
 * policy:  { daily, weekly, monthly }
 * Returns { keep: [{ backupId, reasons: [...] }], remove: [backupId] }.
 */
function planRetention(backups, policy, now = new Date()) {
  const verified = backups.filter((backup) => backup.status === 'VERIFIED').sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const reasons = new Map(backups.map((backup) => [backup.backupId, []]));
  const add = (id, reason) => reasons.get(id).push(reason);

  if (verified[0]) add(verified[0].backupId, 'newest verified backup');
  const tiers = [
    ['daily', recentKeys(now, policy.daily, dayKey, (d) => d.setUTCDate(d.getUTCDate() - 1)), dayKey],
    ['weekly', recentKeys(now, policy.weekly, isoWeekKey, (d) => d.setUTCDate(d.getUTCDate() - 7)), isoWeekKey],
    ['monthly', recentKeys(now, policy.monthly, monthKey, (d) => d.setUTCMonth(d.getUTCMonth() - 1, 1)), monthKey]
  ];
  for (const [tier, periods, keyOf] of tiers) {
    const taken = new Set();
    for (const backup of verified) { // newest first: the first backup seen in a period is that period's newest
      const key = keyOf(new Date(backup.createdAt));
      if (periods.has(key) && !taken.has(key)) { taken.add(key); add(backup.backupId, `${tier} ${key}`); }
    }
  }
  for (const backup of backups) {
    if (backup.status !== 'VERIFIED') add(backup.backupId, 'not verified (left for the incomplete-backup check)');
    else if (Date.parse(backup.retainUntil) > now.getTime()) add(backup.backupId, `retained until ${backup.retainUntil}`);
  }

  const newestVerified = verified[0] ? Date.parse(verified[0].createdAt) : null;
  const remove = [];
  for (const backup of verified) {
    if (reasons.get(backup.backupId).length) continue;
    // Never delete unless a newer verified backup exists (it always does here, because the newest is kept, but check it explicitly).
    if (newestVerified !== null && Date.parse(backup.createdAt) < newestVerified) remove.push(backup.backupId);
    else add(backup.backupId, 'no newer verified backup');
  }
  return {
    keep: backups.filter((backup) => reasons.get(backup.backupId).length).map((backup) => ({ backupId: backup.backupId, reasons: reasons.get(backup.backupId) })),
    remove
  };
}

module.exports = { planRetention, isoWeekKey };
