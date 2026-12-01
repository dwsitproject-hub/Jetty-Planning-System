/**
 * Two nodes sharing one database must not do the same work twice.
 * Runs against the real database (DATABASE_URL); skipped when it is not reachable.
 */
import 'dotenv/config';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { claimQueuedEmails } from './notification-email-worker.js';
import { claimDueWebhookDeliveries } from './integration-webhooks.js';
import { failAbandonedJobs, failOwnRunningJobs } from './atg-gap-jobs.js';
import { INSTANCE_ID } from './instance-id.js';
import { acquireAdvisoryLock, tryHoldLock, releaseHeldLock, LOCK_KEYS } from './advisory-lock.js';

const TAG = `multinode-test-${process.pid}`;
const LEASE_MS = 600_000;

let pool;
let otherNode;
let dbUp = false;
const created = { notificationIds: [], apiKeyId: null, jobIds: [] };

async function ids(rows, field) {
  return rows.map((r) => Number(r[field])).sort((a, b) => a - b);
}

describe('multi-node claims (database)', { concurrency: false }, () => {
  before(async () => {
    if (!process.env.DATABASE_URL) return;
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6, connectionTimeoutMillis: 3000 });
    otherNode = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 3000 });
    try {
      await pool.query('SELECT 1');
      const cols = await pool.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'notification_deliveries' AND column_name = 'claimed_at'`
      );
      dbUp = cols.rowCount === 1; // migration 160 applied
    } catch {
      dbUp = false;
    }
  });

  after(async () => {
    if (dbUp) {
      await pool.query('DELETE FROM notifications WHERE id = ANY($1::bigint[])', [created.notificationIds]);
      if (created.apiKeyId) await pool.query('DELETE FROM integration_api_keys WHERE id = $1', [created.apiKeyId]);
      await pool.query('DELETE FROM atg_gap_jobs WHERE id = ANY($1::bigint[])', [created.jobIds]);
    }
    await pool?.end();
    await otherNode?.end();
  });

  it('claims each queued email once when two nodes claim at the same time', async (t) => {
    if (!dbUp) return t.skip('database or migration 160 not available');
    const user = await pool.query('SELECT id FROM users WHERE deleted_at IS NULL ORDER BY id LIMIT 1');
    assert.equal(user.rowCount, 1, 'needs one user in the database');
    const deliveryIds = [];
    for (let i = 0; i < 6; i += 1) {
      const n = await pool.query(
        `INSERT INTO notifications (user_id, event_key, kind, title, body, correlation_id)
         VALUES ($1, 'test.multinode', 'info', 't', 'b', $2) RETURNING id`,
        [user.rows[0].id, `${TAG}-${i}`]
      );
      created.notificationIds.push(Number(n.rows[0].id));
      const d = await pool.query(
        `INSERT INTO notification_deliveries (notification_id, channel, status) VALUES ($1, 'email', 'queued') RETURNING id`,
        [n.rows[0].id]
      );
      deliveryIds.push(Number(d.rows[0].id));
    }

    const [a, b] = await Promise.all([claimQueuedEmails(pool, 1000, LEASE_MS), claimQueuedEmails(otherNode, 1000, LEASE_MS)]);
    const mine = (rows) => rows.map((r) => Number(r.delivery_id)).filter((id) => deliveryIds.includes(id));
    const all = [...mine(a), ...mine(b)].sort((x, y) => x - y);
    assert.deepEqual(all, deliveryIds, 'every email claimed exactly once across both nodes');

    // A fresh claim is not handed out again; an old claim (crashed node) is.
    assert.equal(mine(await claimQueuedEmails(pool, 1000, LEASE_MS)).length, 0);
    await pool.query(`UPDATE notification_deliveries SET claimed_at = NOW() - INTERVAL '20 minutes' WHERE id = ANY($1::bigint[])`, [
      deliveryIds,
    ]);
    assert.equal(mine(await claimQueuedEmails(pool, 1000, LEASE_MS)).length, 6);
  });

  it('claims each due webhook delivery once and leases it', async (t) => {
    if (!dbUp) return t.skip('database or migration 160 not available');
    const key = await pool.query(
      `INSERT INTO integration_api_keys (partner_name, key_prefix, key_hash) VALUES ($1, 'mn', 'x') RETURNING id`,
      [TAG]
    );
    created.apiKeyId = Number(key.rows[0].id);
    const ep = await pool.query(
      `INSERT INTO integration_webhook_endpoints (api_key_id, url, secret_encrypted, secret_prefix)
       VALUES ($1, 'https://example.invalid/hook', 'x', 'x') RETURNING id`,
      [created.apiKeyId]
    );
    const deliveryIds = [];
    for (let i = 0; i < 6; i += 1) {
      const d = await pool.query(
        `INSERT INTO integration_webhook_deliveries (endpoint_id, delivery_id, event_type, si_id, external_reference, payload)
         VALUES ($1, $2, 'test', 0, 'x', '{}'::jsonb) RETURNING id`,
        [ep.rows[0].id, `${TAG}-${i}`]
      );
      deliveryIds.push(Number(d.rows[0].id));
    }

    const [a, b] = await Promise.all([claimDueWebhookDeliveries(pool, 1000, LEASE_MS), claimDueWebhookDeliveries(otherNode, 1000, LEASE_MS)]);
    const mine = (rows) => rows.map((r) => Number(r.id)).filter((id) => deliveryIds.includes(id));
    assert.deepEqual([...mine(a), ...mine(b)].sort((x, y) => x - y), deliveryIds);
    assert.equal(mine(await claimDueWebhookDeliveries(pool, 1000, LEASE_MS)).length, 0, 'leased rows are not due');

    await pool.query(`UPDATE integration_webhook_deliveries SET next_attempt_at = NOW() - INTERVAL '1 minute' WHERE endpoint_id = $1`, [
      ep.rows[0].id,
    ]);
    assert.equal(mine(await claimDueWebhookDeliveries(pool, 1000, LEASE_MS)).length, 6, 'an expired lease is claimable again');
  });

  it('a restarting node fails only abandoned or its own ATG jobs, not another live node’s', async (t) => {
    if (!dbUp) return t.skip('database or migration 160 not available');
    const insert = async (suffix, owner, heartbeatAgo) => {
      const r = await pool.query(
        `INSERT INTO atg_gap_jobs (source_key, kind, gap_keys, owner_instance, heartbeat_at, status)
         VALUES ($1, 'source_preview', '[]'::jsonb, $2, NOW() - ($3::int * INTERVAL '1 second'), 'running') RETURNING id`,
        [`${TAG}-${suffix}`, owner, heartbeatAgo]
      );
      created.jobIds.push(Number(r.rows[0].id));
      return Number(r.rows[0].id);
    };
    const liveOther = await insert('live', 'other-node', 5);
    const dead = await insert('dead', 'dead-node', 600);
    const own = await insert('own', INSTANCE_ID, 5);

    await failAbandonedJobs(pool);
    const status = async (id) => (await pool.query('SELECT status FROM atg_gap_jobs WHERE id = $1', [id])).rows[0].status;
    assert.equal(await status(liveOther), 'running', 'another live node keeps its job');
    assert.equal(await status(dead), 'failed', 'an abandoned job is failed');
    assert.equal(await status(own), 'running');

    await failOwnRunningJobs(pool);
    assert.equal(await status(own), 'failed', 'shutdown fails this node’s own jobs');
    assert.equal(await status(liveOther), 'running');
  });

  it('holds an advisory lock on one connection so another node is blocked until release', async (t) => {
    if (!dbUp) return t.skip('database not available');
    const key = LOCK_KEYS.integrationLogRetention + 1000;
    assert.equal(await tryHoldLock(pool, key), true);
    assert.equal(await tryHoldLock(pool, key), false, 'the same process does not take it twice');
    assert.equal(await acquireAdvisoryLock(otherNode, key), null, 'another node is blocked');
    await releaseHeldLock(key);
    const lock = await acquireAdvisoryLock(otherNode, key);
    assert.ok(lock, 'free again after release');
    await lock.release();
  });
});

describe('lock keys', () => {
  it('are unique, so two jobs never skip each other', () => {
    const values = Object.values(LOCK_KEYS);
    assert.equal(new Set(values).size, values.length);
  });
});
