/**
 * Worker node (JPS_ROLE=worker): queue loops and scheduled jobs, no HTTP server.
 * Started by src/index.js; several workers can run at once because every job holds a database lock.
 */
import { pool, verifyConnection } from './db.js';
import { startBackgroundLoops } from './lib/background-loops.js';
import { startScheduler } from './lib/scheduler.js';
import { buildWorkerJobs } from './lib/worker-jobs.js';
import { installShutdown, onShutdown } from './lib/lifecycle.js';

export async function startWorker() {
  await verifyConnection();
  console.log('Database connection OK (worker)');
  startBackgroundLoops();
  const zone = process.env.JPS_SCHEDULER_TZ || 'Asia/Jakarta';
  onShutdown(startScheduler(buildWorkerJobs(pool), { zone }));
  installShutdown({ db: pool });
}
