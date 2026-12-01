/**
 * PostgreSQL pool settings from the environment.
 *
 * Defaults keep today's behaviour (no TLS setting, pool of 10). For ApsaraDB set:
 *   DATABASE_SSL=verify-full  and  DATABASE_SSL_CA=/path/to/ApsaraDB-CA.pem   (checks the certificate)
 *   DATABASE_SSL=require                                                      (encrypts, no certificate check)
 *
 * node-pg treats `sslmode=require` in the URL as a full certificate check, so the mode is set here
 * explicitly and any `sslmode` in the URL is removed.
 */
import fs from 'fs';

const SSL_MODES = ['disable', 'require', 'verify-full'];

/** @returns {number | undefined} */
export function resolvePoolMax(raw = process.env.PG_POOL_MAX) {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

/**
 * @param {string} url
 * @returns {string} the URL without sslmode / sslrootcert parameters
 */
export function stripSslParams(url) {
  const [base, query] = url.split('?');
  if (!query) return url;
  const kept = query.split('&').filter((p) => !/^(sslmode|sslrootcert|sslcert|sslkey|uselibpqcompat)=/i.test(p));
  return kept.length ? `${base}?${kept.join('&')}` : base;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {(path: string) => string} [readFile]
 * @returns {import('pg').PoolConfig}
 */
export function buildPoolConfig(env = process.env, readFile = (p) => fs.readFileSync(p, 'utf8')) {
  const mode = String(env.DATABASE_SSL || '').trim().toLowerCase();
  if (mode && !SSL_MODES.includes(mode)) {
    throw new Error(`DATABASE_SSL must be one of ${SSL_MODES.join(', ')} (got "${mode}")`);
  }

  const config = {
    connectionString: env.DATABASE_URL,
    // Cloud VPC/NAT/security-group paths can silently drop idle TCP connections without a FIN/RST.
    // Without keepalive + proactive recycling the pool can hand out a dead client (a hung request, then a 504).
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  };

  const max = resolvePoolMax(env.PG_POOL_MAX);
  if (max) config.max = max;

  if (mode === 'require') {
    config.connectionString = stripSslParams(config.connectionString);
    config.ssl = { rejectUnauthorized: false };
  } else if (mode === 'verify-full') {
    const caPath = String(env.DATABASE_SSL_CA || '').trim();
    if (!caPath) throw new Error('DATABASE_SSL=verify-full needs DATABASE_SSL_CA (path to the ApsaraDB CA file)');
    config.connectionString = stripSslParams(config.connectionString);
    config.ssl = { ca: readFile(caPath), rejectUnauthorized: true };
  } else if (mode === 'disable') {
    config.connectionString = stripSslParams(config.connectionString);
    config.ssl = false;
  }
  return config;
}
