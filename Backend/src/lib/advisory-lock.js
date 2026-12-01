/**
 * Session-level Postgres advisory locks held on a dedicated connection.
 *
 * A pooled `pool.query()` may run the lock and the unlock on different connections, so the lock
 * is never released until that connection closes. Holding one client for the whole job avoids that.
 */

/** One key per job. Never reuse a number: two jobs sharing a key silently skip each other. */
export const LOCK_KEYS = Object.freeze({
  slaNotifications: 930931,
  tankGaugingPoll: 930932,
  aisPoll: 930933,
  dailyCargoAggregate: 930934,
  adminOpsAlerts: 930935,
  tankGaugingPurge: 930936,
  integrationLogRetention: 930937,
});

/**
 * @param {import('pg').Pool} pool
 * @param {number} key
 * @returns {Promise<{ release: () => Promise<void> } | null>} null when another session holds the lock
 */
export async function acquireAdvisoryLock(pool, key) {
  const client = await pool.connect();
  let acquired = false;
  try {
    const r = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [key]);
    acquired = Boolean(r.rows[0]?.ok);
  } catch (err) {
    client.release(err);
    throw err;
  }
  if (!acquired) {
    client.release();
    return null;
  }
  return {
    async release() {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [key]);
        client.release();
      } catch (err) {
        // Drop the connection: closing the session releases the lock.
        client.release(err);
      }
    },
  };
}

/** Locks this process holds, by key. A job that is still running blocks its own next tick. */
const held = new Map();

/**
 * @param {import('pg').Pool} pool
 * @param {number} key
 * @returns {Promise<boolean>} true when this process now holds the lock
 */
export async function tryHoldLock(pool, key) {
  if (held.has(key)) return false;
  const lock = await acquireAdvisoryLock(pool, key);
  if (!lock) return false;
  held.set(key, lock);
  return true;
}

export async function releaseHeldLock(key) {
  const lock = held.get(key);
  held.delete(key);
  await lock?.release();
}

/**
 * Run `fn` only if the lock is free.
 * @template T
 * @param {import('pg').Pool} pool
 * @param {number} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<{ skipped: true, reason: 'lock_not_acquired' } | { skipped: false, value: T }>}
 */
export async function withAdvisoryLock(pool, key, fn) {
  const lock = await acquireAdvisoryLock(pool, key);
  if (!lock) return { skipped: true, reason: 'lock_not_acquired' };
  try {
    return { skipped: false, value: await fn() };
  } finally {
    await lock.release();
  }
}
