import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPoolConfig, resolvePoolMax, stripSslParams } from './db-config.js';
import { checkFileStore, fileStoreReadyChecks } from './file-store-check.js';
import { enforceSecrets, findWeakSecrets } from './secret-check.js';
import { readyHandler } from './lifecycle.js';

const URL_PLAIN = 'postgresql://u:p@host:5432/db';

describe('db-config', () => {
  it('keeps today’s behaviour with no settings: no ssl, default pool size', () => {
    const c = buildPoolConfig({ DATABASE_URL: URL_PLAIN });
    assert.equal(c.ssl, undefined);
    assert.equal(c.max, undefined);
    assert.equal(c.connectionString, URL_PLAIN);
    assert.equal(c.keepAlive, true);
  });

  it('takes the pool size from PG_POOL_MAX and ignores nonsense', () => {
    assert.equal(buildPoolConfig({ DATABASE_URL: URL_PLAIN, PG_POOL_MAX: '6' }).max, 6);
    assert.equal(resolvePoolMax('abc'), undefined);
    assert.equal(resolvePoolMax('0'), undefined);
  });

  it('DATABASE_SSL=require encrypts without a certificate check and drops sslmode from the URL', () => {
    const c = buildPoolConfig({ DATABASE_URL: `${URL_PLAIN}?sslmode=require&application_name=jps`, DATABASE_SSL: 'require' });
    assert.deepEqual(c.ssl, { rejectUnauthorized: false });
    assert.equal(c.connectionString, `${URL_PLAIN}?application_name=jps`);
  });

  it('DATABASE_SSL=verify-full checks the certificate against the CA file', () => {
    const c = buildPoolConfig({ DATABASE_URL: URL_PLAIN, DATABASE_SSL: 'verify-full', DATABASE_SSL_CA: '/ca.pem' }, (p) => `PEM:${p}`);
    assert.deepEqual(c.ssl, { ca: 'PEM:/ca.pem', rejectUnauthorized: true });
  });

  it('verify-full without a CA path, or an unknown mode, fails at start-up', () => {
    assert.throws(() => buildPoolConfig({ DATABASE_URL: URL_PLAIN, DATABASE_SSL: 'verify-full' }), /DATABASE_SSL_CA/);
    assert.throws(() => buildPoolConfig({ DATABASE_URL: URL_PLAIN, DATABASE_SSL: 'maybe' }), /must be one of/);
  });

  it('stripSslParams removes only ssl parameters', () => {
    assert.equal(stripSslParams('postgresql://h/db?sslmode=require'), 'postgresql://h/db');
    assert.equal(stripSslParams('postgresql://h/db?a=1&sslmode=verify-full&b=2'), 'postgresql://h/db?a=1&b=2');
  });
});

describe('file store check', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jps-store-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is off unless UPLOAD_MOUNT_REQUIRED=true', () => {
    assert.deepEqual(fileStoreReadyChecks({}, dir), []);
    assert.equal(fileStoreReadyChecks({ UPLOAD_MOUNT_REQUIRED: 'true' }, dir).length, 1);
  });

  it('passes for a writable folder and fails for a missing one', () => {
    assert.equal(checkFileStore({ root: dir }).ok, true);
    assert.equal(checkFileStore({ root: path.join(dir, 'nope') }).ok, false);
  });

  it('with a marker, an unmounted empty folder fails and the real share passes', () => {
    assert.equal(checkFileStore({ root: dir, marker: '.jps-uploads-root' }).ok, false);
    fs.writeFileSync(path.join(dir, '.jps-uploads-root'), '');
    assert.equal(checkFileStore({ root: dir, marker: '.jps-uploads-root' }).ok, true);
  });
});

describe('secret check', () => {
  const strong = 'x'.repeat(40);

  it('accepts long non-default secrets', () => {
    assert.deepEqual(findWeakSecrets({ JWT_SECRET: strong, SSO_TOKEN_SECRET: strong }), []);
    assert.deepEqual(findWeakSecrets({ JWT_SECRET: strong }), [], 'an unset optional secret is fine');
  });

  it('flags missing, short and default-looking secrets', () => {
    assert.equal(findWeakSecrets({}).length, 1);
    assert.match(findWeakSecrets({ JWT_SECRET: 'short' })[0], /shorter than 32/);
    assert.match(findWeakSecrets({ JWT_SECRET: `change-me-${strong}` })[0], /default/);
  });

  it('warns by default and exits only when REQUIRE_STRONG_SECRETS=true', () => {
    const calls = { warn: 0, error: 0, exit: [] };
    const log = { warn: () => calls.warn++, error: () => calls.error++, exit: (c) => calls.exit.push(c) };
    enforceSecrets({ JWT_SECRET: 'short' }, log);
    assert.deepEqual(calls, { warn: 1, error: 0, exit: [] });
    enforceSecrets({ JWT_SECRET: 'short', REQUIRE_STRONG_SECRETS: 'true' }, log);
    assert.deepEqual(calls.exit, [1]);
  });
});

describe('ready handler with extra checks', () => {
  const res = () => ({
    code: 200,
    body: null,
    status(c) {
      this.code = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  });
  const db = { query: async () => ({}) };

  it('is ready when the database and every extra check pass', async () => {
    const r = res();
    await readyHandler(db, [{ name: 'file-store', run: () => ({ ok: true }) }])({}, r);
    assert.equal(r.code, 200);
  });

  it('is 503 and names the failed extra check', async () => {
    const r = res();
    await readyHandler(db, [{ name: 'file-store', run: () => ({ ok: false, error: 'no mount' }) }])({}, r);
    assert.equal(r.code, 503);
    assert.deepEqual(r.body, { status: 'unavailable', failed: 'file-store' });
  });
});
