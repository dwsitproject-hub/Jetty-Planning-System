/**
 * Background jobs for ATG gap preview / simulate / resync.
 * The HTTP call returns a job id at once; the page polls the job row for progress and result.
 */

import { INSTANCE_ID } from './instance-id.js';

export const JOB_KINDS = ['preview', 'simulate', 'resync', 'source_preview', 'source_recover'];
const STALE_AFTER_MINUTES = 15;
const PROGRESS_MIN_INTERVAL_MS = 700;
const HEARTBEAT_INTERVAL_MS = 30_000;
/** Three missed heartbeats: the owner node is gone. */
const ABANDONED_AFTER_SECONDS = 90;

export class JobAlreadyRunningError extends Error {
  constructor() {
    super('another_resync_running');
    this.statusCode = 409;
  }
}

function mapJob(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    operationId: row.operation_id == null ? null : Number(row.operation_id),
    sourceKey: row.source_key ?? null,
    kind: row.kind,
    status: row.status,
    gapKeys: row.gap_keys ?? [],
    progress: row.progress ?? null,
    result: row.result ?? null,
    error: row.error ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
  };
}

/**
 * Fail jobs whose owner stopped sending heartbeats (crashed node). Jobs another live node is
 * still running keep their heartbeat fresh, so a node that restarts never cancels them.
 */
export async function failAbandonedJobs(db) {
  const r = await db.query(
    `UPDATE atg_gap_jobs
     SET status = 'failed', error = 'interrupted_by_restart', finished_at = NOW(), updated_at = NOW()
     WHERE status = 'running'
       AND COALESCE(heartbeat_at, updated_at) < NOW() - ($1::int * INTERVAL '1 second')`,
    [ABANDONED_AFTER_SECONDS]
  );
  return r.rowCount;
}

/** On shutdown, fail this node's own running jobs at once instead of waiting for the heartbeat to go stale. */
export async function failOwnRunningJobs(db) {
  const r = await db.query(
    `UPDATE atg_gap_jobs
     SET status = 'failed', error = 'interrupted_by_restart', finished_at = NOW(), updated_at = NOW()
     WHERE status = 'running' AND owner_instance = $1`,
    [INSTANCE_ID]
  );
  return r.rowCount;
}

async function failStaleJobs(db, { operationId, sourceKey }) {
  await db.query(
    `UPDATE atg_gap_jobs
     SET status = 'failed', error = 'timed_out', finished_at = NOW(), updated_at = NOW()
     WHERE status = 'running'
       AND (operation_id = $1::bigint OR source_key = $2::text)
       AND created_at < NOW() - ($3::int * INTERVAL '1 minute')`,
    [operationId ?? null, sourceKey ?? null, STALE_AFTER_MINUTES]
  );
}

export async function getJob(db, jobId) {
  const r = await db.query(`SELECT * FROM atg_gap_jobs WHERE id = $1`, [jobId]);
  return mapJob(r.rows[0]);
}

/**
 * Running job per operation, for the cards on System Health.
 * @returns {Promise<Map<number, { id: number, kind: string, createdAt: string, progress: object|null }>>}
 */
export async function loadActiveJobs(db, operationIds) {
  const map = new Map();
  if (!operationIds?.length) return map;
  let rows;
  try {
    rows = (
      await db.query(
        `SELECT * FROM atg_gap_jobs
         WHERE status = 'running' AND operation_id = ANY($1::bigint[])
           AND created_at >= NOW() - ($2::int * INTERVAL '1 minute')`,
        [operationIds, STALE_AFTER_MINUTES]
      )
    ).rows;
  } catch (err) {
    if (err.code === '42P01') return map; // migration 147 not applied yet: the card must still load
    throw err;
  }
  for (const row of rows) {
    const job = mapJob(row);
    map.set(job.operationId, { id: job.id, kind: job.kind, createdAt: job.createdAt, progress: job.progress, gapKeys: job.gapKeys });
  }
  return map;
}

async function createJob(db, { operationId = null, sourceKey = null, kind, gapKeys, userId }) {
  await failAbandonedJobs(db);
  await failStaleJobs(db, { operationId, sourceKey });
  try {
    const r = await db.query(
      `INSERT INTO atg_gap_jobs (operation_id, source_key, kind, gap_keys, created_by, owner_instance, heartbeat_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, NOW()) RETURNING id`,
      [operationId, sourceKey, kind, JSON.stringify(gapKeys ?? []), userId ?? null, INSTANCE_ID]
    );
    return Number(r.rows[0].id);
  } catch (err) {
    if (err.code === '23505') throw new JobAlreadyRunningError();
    throw err;
  }
}

/** Throttled writer so a chatty download loop does not hammer the database. */
function makeProgressWriter(db, jobId) {
  let lastAt = 0;
  let lastStep = null;
  return (progress) => {
    const now = Date.now();
    const stepChanged = progress.step !== lastStep;
    const finishedStep = progress.total != null && progress.done >= progress.total;
    if (!stepChanged && !finishedStep && now - lastAt < PROGRESS_MIN_INTERVAL_MS) return;
    lastAt = now;
    lastStep = progress.step;
    db.query(`UPDATE atg_gap_jobs SET progress = $2::jsonb, updated_at = NOW() WHERE id = $1`, [
      jobId,
      JSON.stringify(progress),
    ]).catch((e) => console.error('ATG gap job progress update failed:', e?.message || e));
  };
}

/**
 * Create the job row, run `work` in the background and store its result or error.
 * @param {import('pg').Pool} db
 * @param {{ operationId?: number, sourceKey?: string, kind: string, gapKeys?: string[], userId?: number|null }} input
 * @param {(onProgress: (p: { step: string, done?: number, total?: number }) => void) => Promise<object>} work
 * @param {{ onFailure?: (err: Error) => void }} [hooks]
 * @returns {Promise<number>} job id
 */
export async function startJob(db, input, work, hooks = {}) {
  const jobId = await createJob(db, input);
  const onProgress = makeProgressWriter(db, jobId);
  const heartbeat = setInterval(() => {
    db.query(`UPDATE atg_gap_jobs SET heartbeat_at = NOW() WHERE id = $1 AND status = 'running'`, [jobId]).catch(
      (e) => console.error('ATG gap job heartbeat failed:', e?.message || e)
    );
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  setImmediate(async () => {
    try {
      const result = await work(onProgress);
      await db.query(
        `UPDATE atg_gap_jobs
         SET status = 'done', result = $2::jsonb, finished_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [jobId, JSON.stringify(result)]
      );
    } catch (err) {
      console.error(`ATG gap job ${jobId} (${input.kind}) failed:`, err);
      try {
        hooks.onFailure?.(err);
      } catch (hookErr) {
        console.error('ATG gap job failure hook failed:', hookErr?.message || hookErr);
      }
      await db
        .query(
          `UPDATE atg_gap_jobs
           SET status = 'failed', error = $2, finished_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [jobId, String(err?.message || err).slice(0, 500)]
        )
        .catch((e) => console.error('ATG gap job failure update failed:', e?.message || e));
    } finally {
      clearInterval(heartbeat);
    }
  });

  return jobId;
}
