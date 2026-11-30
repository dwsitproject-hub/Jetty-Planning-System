/**
 * The scheduled jobs that used to run from the host crontab, as in-process jobs for a worker node.
 * Schedules match the documented cron lines; each job keeps its own database lock.
 */
import { runTankGaugingPollJob } from './tank-gauging-poll-job.js';
import { runNoFlowLiveCheck } from './no-flow-live.js';
import { runSlaNotificationJob } from './sla-notification-job.js';
import { runAdminOpsAlertJob } from './admin-ops-alert-job.js';
import { runDailyProgressAggregationSweep } from './operational-progress.js';
import { LOCK_KEYS, withAdvisoryLock } from './advisory-lock.js';
import { runPurgeAndPrune } from '../../scripts/purge-tank-gauging-samples.js';

const MINUTE_MS = 60_000;

/**
 * @param {import('pg').Pool} db
 * @returns {import('./scheduler.js').ScheduledJob[]}
 */
export function buildWorkerJobs(db) {
  return [
    {
      name: 'tank-gauging-poll',
      everyMs: 15 * MINUTE_MS,
      run: async () => {
        const result = await runTankGaugingPollJob(db, {});
        if (!result.skipped) {
          // Fresh ATG samples: close open stops where flow is back, alert on new no-flow runs.
          await runNoFlowLiveCheck(db).catch((e) => console.error('[worker] no-flow live check failed:', e?.message || e));
        }
        return result;
      },
    },
    { name: 'admin-ops-alerts', everyMs: 15 * MINUTE_MS, run: () => runAdminOpsAlertJob(db, {}) },
    { name: 'sla-d1', everyMs: 30 * MINUTE_MS, run: () => runSlaNotificationJob(db, 'd1') },
    {
      name: 'daily-cargo-aggregate',
      everyMs: 60 * MINUTE_MS,
      run: () =>
        withAdvisoryLock(db, LOCK_KEYS.dailyCargoAggregate, () => runDailyProgressAggregationSweep(db, { portId: null })),
    },
    { name: 'sla-breach', daily: { hour: 1, minute: 0 }, run: () => runSlaNotificationJob(db, 'breach') },
    { name: 'tank-gauging-purge', daily: { hour: 2, minute: 20 }, run: () => runPurgeAndPrune(db, {}) },
  ];
}
