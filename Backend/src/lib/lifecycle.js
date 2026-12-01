/**
 * Process lifecycle for running several nodes behind a load balancer:
 * liveness / readiness checks and a graceful shutdown on SIGTERM.
 */

let shuttingDown = false;
const inFlight = new Set();
const stoppers = [];

export function isShuttingDown() {
  return shuttingDown;
}

/** Track a background task so shutdown waits for it instead of cutting it off mid-send. */
export function trackTask(promise) {
  inFlight.add(promise);
  const done = () => inFlight.delete(promise);
  promise.then(done, done);
  return promise;
}

/** Register something to stop first on shutdown (timers that would start new work). */
export function onShutdown(stop) {
  stoppers.push(stop);
}

export function readNumberEnv(name, fallback, min = 0) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * @param {{ query: (sql: string) => Promise<unknown> }} db
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
export async function checkDatabaseReady(db, timeoutMs = readNumberEnv('HEALTH_DB_TIMEOUT_MS', 2000, 100)) {
  let timer;
  try {
    await Promise.race([
      db.query('SELECT 1'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('database check timed out')), timeoutMs);
      }),
    ]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** The process is up. Never touches the database, so a database blip cannot restart the node. */
export function liveHandler(_req, res) {
  res.json({ status: 'ok' });
}

/**
 * Ready to take traffic: not draining, the database answers quickly, and every extra check passes.
 * @param {{ query: (sql: string) => Promise<unknown> }} db
 * @param {Array<{ name: string, run: () => { ok: boolean, error?: string } | Promise<{ ok: boolean, error?: string }> }>} [checks]
 */
export function readyHandler(db, checks = []) {
  return async (_req, res) => {
    if (shuttingDown) return res.status(503).json({ status: 'draining' });
    const result = await checkDatabaseReady(db);
    if (!result.ok) return res.status(503).json({ status: 'unavailable', failed: 'database' });
    for (const check of checks) {
      const outcome = await check.run();
      if (!outcome.ok) {
        console.error(`[health] ready check "${check.name}" failed: ${outcome.error}`);
        return res.status(503).json({ status: 'unavailable', failed: check.name });
      }
    }
    return res.json({ status: 'ok' });
  };
}

/**
 * Stop on SIGTERM / SIGINT: stop new work, let in-flight requests and tasks finish, clean up, exit.
 * @param {{ server?: import('http').Server | null, db: import('pg').Pool, afterDrain?: Array<() => Promise<unknown>> }} opts
 */
export function installShutdown({ server = null, db, afterDrain = [] }) {
  const timeoutMs = readNumberEnv('SHUTDOWN_TIMEOUT_MS', 25_000, 1000);

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[lifecycle] ${signal} received, draining (max ${timeoutMs}ms)`);
    const force = setTimeout(() => {
      console.error('[lifecycle] drain timed out, forcing exit');
      process.exit(1);
    }, timeoutMs);
    force.unref();

    try {
      for (const stop of stoppers) await stop();
      if (server) {
        await new Promise((resolve) => {
          server.close(() => resolve());
          server.closeIdleConnections?.();
        });
      }
      await Promise.allSettled([...inFlight]);
      for (const step of afterDrain) {
        await step().catch((err) => console.error('[lifecycle] cleanup step failed:', err?.message || err));
      }
      await db.end();
      process.exit(0);
    } catch (err) {
      console.error('[lifecycle] shutdown failed:', err?.message || err);
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
