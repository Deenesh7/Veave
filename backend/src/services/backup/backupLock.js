// A lease lock in MongoDB so that only one backup runs at a time, across processes and machines (two timers, a manual run during a
// scheduled one). The holder renews the lease while it works; a holder that died (server restart, kill -9) stops renewing, and the next run
// takes the lock over once the lease has expired. Release only removes a lock this holder still owns.
const os = require('os');
const crypto = require('crypto');
const mongoose = require('mongoose');

const COLLECTION = 'backuplocks';

class LockHeldError extends Error {
  constructor(lock) {
    super(`Another backup is running (started ${lock?.acquiredAt?.toISOString?.() || 'recently'} on ${lock?.host || 'another host'}); this run was skipped.`);
    this.name = 'LockHeldError'; this.code = 'BACKUP_LOCKED'; this.recoverable = false; this.lock = lock;
  }
}

function collection(connection = mongoose.connection) {
  if (!connection?.db) throw new Error('The backup lock needs a database connection.');
  return connection.db.collection(COLLECTION);
}

/** Takes the lock `name` for `leaseMs`, renewing it every leaseMs/3. Returns { owner, release(), lost() }. Throws LockHeldError. */
async function acquire(name, { leaseMs, connection, now = () => new Date() } = {}) {
  const locks = collection(connection);
  const owner = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
  const at = now();
  const document = { owner, host: os.hostname(), acquiredAt: at, expiresAt: new Date(at.getTime() + leaseMs) };
  try {
    // Either the lock does not exist (upsert inserts it) or its lease has expired (the filter matches it). A live lock matches nothing,
    // so the upsert tries to insert a second document with the same _id and the unique _id index refuses it.
    await locks.findOneAndUpdate({ _id: name, expiresAt: { $lte: at } }, { $set: document }, { upsert: true });
  } catch (error) {
    if (error?.code === 11000) throw new LockHeldError(await locks.findOne({ _id: name }));
    throw error;
  }
  let lost = false;
  const timer = setInterval(async () => {
    try {
      const renewed = await locks.updateOne({ _id: name, owner }, { $set: { expiresAt: new Date(now().getTime() + leaseMs) } });
      if (!renewed.matchedCount) lost = true;
    } catch { /* a failed renewal is retried on the next tick; the lease covers two missed ticks */ }
  }, Math.max(1000, Math.floor(leaseMs / 3)));
  timer.unref();
  return {
    owner,
    lost: () => lost,
    release: async () => { clearInterval(timer); await locks.deleteOne({ _id: name, owner }).catch(() => {}); }
  };
}

module.exports = { acquire, LockHeldError, COLLECTION };
