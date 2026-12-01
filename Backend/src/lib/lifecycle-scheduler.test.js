import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { msUntilNextDaily, startScheduler } from './scheduler.js';
import { checkDatabaseReady, readyHandler, liveHandler } from './lifecycle.js';

const ZONE = 'Asia/Jakarta';
const at = (iso) => DateTime.fromISO(iso, { zone: ZONE });
const MIN = 60_000;

function fakeRes() {
  return {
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
  };
}

describe('msUntilNextDaily', () => {
  it('waits until later today when the time has not passed', () => {
    assert.equal(msUntilNextDaily({ hour: 1, minute: 0 }, ZONE, at('2026-11-30T00:30:00')), 30 * MIN);
  });

  it('waits until tomorrow when the time has passed', () => {
    assert.equal(msUntilNextDaily({ hour: 2, minute: 20 }, ZONE, at('2026-11-30T03:00:00')), (23 * 60 + 20) * MIN);
  });

  it('waits a full day when it is exactly that time', () => {
    assert.equal(msUntilNextDaily({ hour: 1, minute: 0 }, ZONE, at('2026-11-30T01:00:00')), 24 * 60 * MIN);
  });

  it('reads the clock in the given zone, not the host zone', () => {
    const utcNow = DateTime.fromISO('2026-11-29T18:30:00', { zone: 'UTC' }); // 01:30 in Jakarta
    assert.equal(msUntilNextDaily({ hour: 2, minute: 20 }, ZONE, utcNow), 50 * MIN);
  });
});

describe('startScheduler', () => {
  it('skips a tick while the previous run of the same job is still going', async () => {
    let started = 0;
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const stop = startScheduler([{ name: 'slow', everyMs: 20, run: () => { started += 1; return gate; } }], { zone: ZONE });
    // first run is delayed 15s by design; drive it through the interval instead
    await new Promise((r) => setTimeout(r, 120));
    release();
    stop();
    assert.equal(started, 1, 'overlapping ticks did not start a second run');
  });
});

describe('health checks', () => {
  it('live always answers ok without touching the database', () => {
    const res = fakeRes();
    liveHandler({}, res);
    assert.deepEqual(res.body, { status: 'ok' });
  });

  it('ready is 200 when the database answers', async () => {
    const res = fakeRes();
    await readyHandler({ query: async () => ({}) })({}, res);
    assert.equal(res.code, 200);
  });

  it('ready is 503 when the database fails', async () => {
    const res = fakeRes();
    await readyHandler({ query: async () => { throw new Error('down'); } })({}, res);
    assert.equal(res.code, 503);
    assert.deepEqual(res.body, { status: 'unavailable', failed: 'database' });
  });

  it('ready is 503 when the database is too slow, and answers fast', async () => {
    const started = Date.now();
    const result = await checkDatabaseReady({ query: () => new Promise(() => {}) }, 150);
    assert.equal(result.ok, false);
    assert.ok(Date.now() - started < 1000);
  });
});
