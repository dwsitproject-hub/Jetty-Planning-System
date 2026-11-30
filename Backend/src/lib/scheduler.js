/**
 * In-process scheduler for the jobs that used to run from the host crontab.
 * Each job still takes its own database lock, so a second node can never double-run it.
 */
import { DateTime } from 'luxon';
import { trackTask } from './lifecycle.js';

const FIRST_RUN_DELAY_MS = 15_000;

/**
 * Milliseconds until the next wall-clock hh:mm in the given zone.
 * @param {{ hour: number, minute: number }} at
 */
export function msUntilNextDaily(at, zone, now = DateTime.now()) {
  const current = now.setZone(zone);
  let next = current.set({ hour: at.hour, minute: at.minute, second: 0, millisecond: 0 });
  if (next <= current) next = next.plus({ days: 1 });
  return next.toMillis() - current.toMillis();
}

/**
 * @typedef {{ name: string, run: () => Promise<unknown> } & ({ everyMs: number } | { daily: { hour: number, minute: number } })} ScheduledJob
 */

/**
 * @param {ScheduledJob[]} jobs
 * @param {{ zone: string }} opts
 * @returns {() => void} stop function
 */
export function startScheduler(jobs, { zone }) {
  const timers = [];
  let stopped = false;

  function runOnce(job) {
    if (job.running) {
      console.warn(`[scheduler] ${job.name} still running, skipping this tick`);
      return;
    }
    job.running = true;
    trackTask(
      Promise.resolve()
        .then(job.run)
        .then((result) => {
          if (result?.skipped) console.log(`[scheduler] ${job.name} skipped (${result.reason ?? 'skipped'})`);
        })
        .catch((err) => console.error(`[scheduler] ${job.name} failed:`, err?.message || err))
        .finally(() => {
          job.running = false;
        })
    );
  }

  function scheduleDaily(job) {
    const timer = setTimeout(() => {
      if (stopped) return;
      runOnce(job);
      scheduleDaily(job);
    }, msUntilNextDaily(job.daily, zone));
    timer.unref?.();
    timers.push(timer);
  }

  jobs.forEach((def, index) => {
    const job = { ...def, running: false };
    if (job.everyMs) {
      const first = setTimeout(() => runOnce(job), FIRST_RUN_DELAY_MS + index * 2000);
      first.unref?.();
      const every = setInterval(() => runOnce(job), job.everyMs);
      every.unref?.();
      timers.push(first, every);
    } else {
      scheduleDaily(job);
    }
  });

  console.log(`[scheduler] started ${jobs.length} jobs (zone ${zone})`);
  return () => {
    stopped = true;
    timers.forEach((t) => {
      clearTimeout(t);
      clearInterval(t);
    });
  };
}
