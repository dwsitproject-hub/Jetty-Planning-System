/**
 * Start-up check for default or weak signing secrets. Every node must share the same values,
 * and a default value means anyone can forge a login token.
 */

const SECRETS = ['JWT_SECRET', 'SSO_TOKEN_SECRET'];
const DEFAULT_LOOKING = /^(change[-_ ]?me|secret|password|dev|test|default|jps)/i;

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]} one message per weak secret that is set (unset optional secrets are skipped)
 */
export function findWeakSecrets(env) {
  const problems = [];
  for (const name of SECRETS) {
    const value = String(env[name] || '');
    if (!value) {
      if (name === 'JWT_SECRET') problems.push('JWT_SECRET is not set');
      continue;
    }
    if (value.length < 32) problems.push(`${name} is shorter than 32 characters`);
    else if (DEFAULT_LOOKING.test(value)) problems.push(`${name} looks like a default value`);
  }
  return problems;
}

/**
 * Warn on weak secrets; exit when REQUIRE_STRONG_SECRETS=true.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ warn: Function, error: Function, exit: (code: number) => void }} [log]
 */
export function enforceSecrets(env = process.env, log = { warn: console.warn, error: console.error, exit: process.exit }) {
  const problems = findWeakSecrets(env);
  if (!problems.length) return;
  const strict = String(env.REQUIRE_STRONG_SECRETS || '').trim().toLowerCase() === 'true';
  for (const p of problems) (strict ? log.error : log.warn)(`${strict ? 'FATAL' : 'WARNING'}: ${p}`);
  if (strict) log.exit(1);
}
