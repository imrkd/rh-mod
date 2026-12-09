// A lock on one thing in the store, held by the process that runs Git on it for as long as
// the commands run. The store's write transaction is not held meanwhile, so runners keep
// writing their heartbeats. A lock is a row that names its holder's process. A holder that
// died without releasing it is recognised by its process being gone, and by nothing else:
// a lock is never taken over because it is old.
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export const lockSchema = 'CREATE TABLE IF NOT EXISTS store_locks(name TEXT PRIMARY KEY,pid INTEGER NOT NULL,taken INTEGER NOT NULL);';

export class LockBusy extends Error {}

// When a process started, to the second, or null when that cannot be read.
function processStart(pid) {
  return new Promise((done) => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' }, timeout: 2000 }, (error, stdout) => {
      const started = error ? NaN : Date.parse(stdout.trim());
      done(Number.isFinite(started) ? started : null);
    });
  });
}

export function storeLocks(db) {
  const take = db.prepare('INSERT OR IGNORE INTO store_locks(name,pid,taken) VALUES(?,?,?)');
  const read = db.prepare('SELECT pid,taken FROM store_locks WHERE name=?');
  const release = db.prepare('DELETE FROM store_locks WHERE name=? AND pid=? AND taken=?');
  const mine = new Set();

  // Whether the process that took this lock is gone.
  async function abandoned(lock) {
    if (lock.pid === process.pid) return true; // An earlier process with this number. This one's own locks never reach here.
    try {
      process.kill(lock.pid, 0);
    } catch (error) {
      return error.code === 'ESRCH';
    }
    // The number is in use. A process that started after the lock was taken is a different one.
    const started = await processStart(lock.pid);
    return started !== null && started > lock.taken;
  }

  // Whether a live process holds the lock. Clears one whose holder is gone.
  async function held(name) {
    if (mine.has(name)) return true;
    const lock = read.get(name);
    if (!lock) return false;
    if (!(await abandoned(lock))) return true;
    release.run(name, lock.pid, lock.taken);
    return false;
  }

  // Run an operation while holding the lock. Waits for a live holder up to waitMs, then throws
  // LockBusy. Not reentrant: an operation must not take the lock it already holds.
  async function hold(name, operation, { waitMs = 15000, busy = 'Another request is working on this. Try again.' } = {}) {
    const deadline = Date.now() + waitMs;
    let taken;
    for (;;) {
      if (!mine.has(name)) {
        taken = Date.now();
        if (take.run(name, process.pid, taken).changes) break;
        if (!(await held(name))) continue;
      }
      if (Date.now() >= deadline) throw new LockBusy(busy);
      await delay(30);
    }
    mine.add(name);
    try {
      return await operation();
    } finally {
      mine.delete(name);
      release.run(name, process.pid, taken);
    }
  }

  // present is the cheap, synchronous form for use inside a transaction: it does not check the holder.
  // heldByOther checks whether another process (not this one's active hold) owns the lock.
  return {
    hold,
    held,
    present: (name) => Boolean(read.get(name)),
    heldByOther: (name) => !mine.has(name) && Boolean(read.get(name)),
    isMine: (name) => mine.has(name),
  };
}

export function holdUnlessHeld(locks, name, heldLocks, operation, options) {
  if (heldLocks?.has(name)) {
    if (!locks.isMine(name)) throw Error('Expected lock ' + name + ' to be held by this process.');
    return operation();
  }
  return locks.hold(name, operation, options);
}
