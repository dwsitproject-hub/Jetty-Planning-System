/**
 * Partner integration webhooks — registration, enqueue, delivery.
 * Contract: Docs/Guide/INBOUND-SHIPPING-INSTRUCTION-PARTNER-API.md v5.0
 */
import crypto from 'crypto';
import { pool } from '../db.js';
import { buildPartnerInstructionPayload } from './integration-partner-payload.js';
import {
  PARTNER_SUBMISSION_BY_PLAN_SQL,
  PARTNER_SUBMISSION_BY_SI_SQL,
  resolvePartnerCargoOpsWindow,
} from './integration-master-data.js';
import { decryptSmtpPassword, encryptSmtpPassword } from './smtp-config.js';

export const WEBHOOK_EVENT_TYPES = ['status.changed', 'schedule.updated'];
export const MAX_ACTIVE_WEBHOOKS_PER_KEY = 3;
export const WEBHOOK_DELIVERY_TIMEOUT_MS = 15_000;
export const WEBHOOK_RETRY_DELAYS_MS = [60_000, 300_000, 900_000, 3_600_000, 21_600_000];

function encryptSecret(plaintext) {
  return encryptSmtpPassword(plaintext);
}

function decryptSecret(ciphertext) {
  return decryptSmtpPassword(ciphertext);
}

export function generateWebhookSecret() {
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

export function newDeliveryId() {
  return `whd_${crypto.randomBytes(12).toString('hex')}`;
}

export function webhookSecretPrefix(secret) {
  return String(secret).slice(0, 14);
}

/** @param {string} secret @param {number} timestampMs @param {string} body */
export function signWebhookPayload(secret, timestampMs, body) {
  const payload = `${timestampMs}.${body}`;
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

function endpointAcceptsEvent(events, eventType) {
  const list = Array.isArray(events) ? events : [];
  if (list.includes('*')) return true;
  return list.includes(eventType);
}

/** @param {string} url */
export function isValidWebhookEndpointUrl(url) {
  try {
    const u = new URL(String(url).trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

const INVALID_WEBHOOK_URL = 'url must be a valid HTTP or HTTPS URL';

export function toWebhookEndpointRow(row) {
  return {
    id: Number(row.id),
    url: row.url,
    events: row.events ?? ['*'],
    active: Boolean(row.active),
    secret_prefix: row.secret_prefix,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {number} apiKeyId
 * @param {{ url: string, events?: string[], secret?: string | null }} input
 */
export async function createWebhookEndpoint(db, apiKeyId, input) {
  const url = String(input.url ?? '').trim();
  if (!url || !isValidWebhookEndpointUrl(url)) {
    return { error: INVALID_WEBHOOK_URL };
  }
  const eventsRaw = input.events ?? ['*'];
  if (!Array.isArray(eventsRaw) || eventsRaw.length === 0) {
    return { error: 'events must be a non-empty array' };
  }
  const events = eventsRaw.map((e) => String(e).trim()).filter(Boolean);
  const invalid = events.filter((e) => e !== '*' && !WEBHOOK_EVENT_TYPES.includes(e));
  if (invalid.length > 0) {
    return { error: `unknown events: ${invalid.join(', ')}` };
  }

  const count = await db.query(
    `SELECT COUNT(*)::int AS c FROM integration_webhook_endpoints WHERE api_key_id = $1 AND active`,
    [apiKeyId]
  );
  if ((count.rows[0]?.c ?? 0) >= MAX_ACTIVE_WEBHOOKS_PER_KEY) {
    return { error: `maximum ${MAX_ACTIVE_WEBHOOKS_PER_KEY} active webhook endpoints per API key` };
  }

  const plaintextSecret =
    input.secret != null && String(input.secret).trim() !== ''
      ? String(input.secret).trim()
      : generateWebhookSecret();
  if (plaintextSecret.length < 16) {
    return { error: 'secret must be at least 16 characters when provided' };
  }

  const ins = await db.query(
    `INSERT INTO integration_webhook_endpoints (api_key_id, url, secret_encrypted, secret_prefix, events, active)
     VALUES ($1, $2, $3, $4, $5, TRUE)
     RETURNING id, url, events, active, secret_prefix, created_at, updated_at`,
    [apiKeyId, url, encryptSecret(plaintextSecret), webhookSecretPrefix(plaintextSecret), events]
  );
  return {
    endpoint: toWebhookEndpointRow(ins.rows[0]),
    plaintextSecret,
  };
}

/**
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {number} apiKeyId
 * @param {number} endpointId
 * @param {{ url?: string, events?: string[], active?: boolean, rotate_secret?: boolean, secret?: string }} input
 */
export async function updateWebhookEndpoint(db, apiKeyId, endpointId, input) {
  const cur = await db.query(
    `SELECT id, url, events, active, secret_encrypted, secret_prefix
     FROM integration_webhook_endpoints WHERE id = $1 AND api_key_id = $2`,
    [endpointId, apiKeyId]
  );
  if (cur.rows.length === 0) return { error: 'not_found' };
  const row = cur.rows[0];

  let url = row.url;
  if (input.url != null) {
    url = String(input.url).trim();
    if (!url || !isValidWebhookEndpointUrl(url)) return { error: INVALID_WEBHOOK_URL };
  }

  let events = row.events ?? ['*'];
  if (input.events != null) {
    if (!Array.isArray(input.events) || input.events.length === 0) {
      return { error: 'events must be a non-empty array' };
    }
    events = input.events.map((e) => String(e).trim()).filter(Boolean);
    const invalid = events.filter((e) => e !== '*' && !WEBHOOK_EVENT_TYPES.includes(e));
    if (invalid.length > 0) return { error: `unknown events: ${invalid.join(', ')}` };
  }

  const active = input.active !== undefined ? Boolean(input.active) : Boolean(row.active);

  let secretEncrypted = row.secret_encrypted;
  let secretPrefix = row.secret_prefix;
  let plaintextSecret = null;
  if (input.rotate_secret || input.secret != null) {
    plaintextSecret =
      input.secret != null && String(input.secret).trim() !== ''
        ? String(input.secret).trim()
        : generateWebhookSecret();
    if (plaintextSecret.length < 16) return { error: 'secret must be at least 16 characters when provided' };
    secretEncrypted = encryptSecret(plaintextSecret);
    secretPrefix = webhookSecretPrefix(plaintextSecret);
  }

  const upd = await db.query(
    `UPDATE integration_webhook_endpoints SET
       url = $1, events = $2, active = $3, secret_encrypted = $4, secret_prefix = $5, updated_at = NOW()
     WHERE id = $6
     RETURNING id, url, events, active, secret_prefix, created_at, updated_at`,
    [url, events, active, secretEncrypted, secretPrefix, endpointId]
  );
  return { endpoint: toWebhookEndpointRow(upd.rows[0]), plaintextSecret };
}

export async function listWebhookEndpoints(db, apiKeyId) {
  const r = await db.query(
    `SELECT id, url, events, active, secret_prefix, created_at, updated_at
     FROM integration_webhook_endpoints WHERE api_key_id = $1 ORDER BY id DESC`,
    [apiKeyId]
  );
  return r.rows.map(toWebhookEndpointRow);
}

export async function deactivateWebhookEndpoint(db, apiKeyId, endpointId) {
  const r = await db.query(
    `UPDATE integration_webhook_endpoints SET active = FALSE, updated_at = NOW()
     WHERE id = $1 AND api_key_id = $2
     RETURNING id`,
    [endpointId, apiKeyId]
  );
  return r.rows.length > 0;
}

/** @param {import('pg').Pool} db @param {{ shipmentPlanId?: number, shippingInstructionId?: number, eventTypes: string[] }} opts */
async function loadSubmissionRows(db, { shipmentPlanId, shippingInstructionId }) {
  if (shippingInstructionId != null) {
    const r = await db.query(PARTNER_SUBMISSION_BY_SI_SQL, [shippingInstructionId]);
    return r.rows;
  }
  if (shipmentPlanId != null) {
    const r = await db.query(PARTNER_SUBMISSION_BY_PLAN_SQL, [shipmentPlanId]);
    return r.rows;
  }
  return [];
}

/**
 * Valid event types for an enqueue request. A schedule change also evaluates `status.changed`,
 * because partner stages (Berthed, Start Cargo, Cargo Done, ...) follow schedule timestamps.
 * @param {string[] | undefined} requested
 */
export function expandWebhookEventTypes(requested) {
  const types = (requested ?? []).filter((e) => WEBHOOK_EVENT_TYPES.includes(e));
  if (types.includes('schedule.updated') && !types.includes('status.changed')) {
    types.push('status.changed');
  }
  return types;
}

/** Partner status carried by the latest status.changed delivery for this endpoint and instruction. */
async function lastQueuedStatus(db, endpointId, siId) {
  const r = await db.query(
    `SELECT payload->'data'->>'status' AS status
     FROM integration_webhook_deliveries
     WHERE endpoint_id = $1 AND si_id = $2 AND event_type = 'status.changed'
     ORDER BY id DESC
     LIMIT 1`,
    [endpointId, siId]
  );
  return r.rows[0]?.status ?? null;
}

/**
 * Enqueue webhook deliveries for integration submissions tied to a plan or SI.
 * `status.changed` is skipped for an endpoint when its last one already carried the same status.
 * @param {import('pg').Pool} db
 * @param {{ shipmentPlanId?: number, shippingInstructionId?: number, eventTypes: string[] }} opts
 */
export async function enqueueIntegrationWebhookEvents(db, opts) {
  const eventTypes = expandWebhookEventTypes(opts.eventTypes);
  if (eventTypes.length === 0) return 0;

  const rows = await loadSubmissionRows(db, opts);
  if (rows.length === 0) return 0;

  let enqueued = 0;
  for (const row of rows) {
    const apiKeyId = Number(row.api_key_id);
    if (!Number.isFinite(apiKeyId)) continue;

    const endpoints = await db.query(
      `SELECT id, events FROM integration_webhook_endpoints WHERE api_key_id = $1 AND active`,
      [apiKeyId]
    );
    if (endpoints.rows.length === 0) continue;

    const data = buildPartnerInstructionPayload(row);
    for (const eventType of eventTypes) {
      const body = {
        event: eventType,
        occurred_at: new Date().toISOString(),
        data,
      };
      for (const ep of endpoints.rows) {
        if (!endpointAcceptsEvent(ep.events, eventType)) continue;
        if (
          eventType === 'status.changed' &&
          (await lastQueuedStatus(db, ep.id, Number(row.si_id))) === data.status
        ) {
          continue;
        }
        await db.query(
          `INSERT INTO integration_webhook_deliveries (
             endpoint_id, delivery_id, event_type, si_id, external_reference, payload, status, next_attempt_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', NOW())`,
          [
            ep.id,
            newDeliveryId(),
            eventType,
            Number(row.si_id),
            row.external_reference,
            body,
          ]
        );
        enqueued += 1;
      }
    }
  }
  return enqueued;
}

/** Fire-and-forget after HTTP handlers commit. */
export function triggerPartnerWebhooksDeferred(opts) {
  setImmediate(() => {
    enqueueIntegrationWebhookEvents(pool, opts).catch((err) => {
      console.error('[integration-webhooks] enqueue failed:', err?.message || err);
    });
  });
}

/**
 * Push `schedule.updated` (and the derived status change) for the instruction behind an operation.
 * @param {number} operationId
 */
export async function triggerPartnerScheduleWebhookForOperation(operationId) {
  const r = await pool.query(
    `SELECT shipping_instruction_id FROM operations WHERE id = $1 AND deleted_at IS NULL`,
    [operationId]
  );
  const siId = r.rows[0]?.shipping_instruction_id;
  if (siId == null) return;
  triggerPartnerWebhooksDeferred({
    shippingInstructionId: Number(siId),
    eventTypes: ['schedule.updated'],
  });
}

function instantMs(v) {
  if (v == null || v === '') return null;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
}

/** True when Hose On, Start Cargo, Cargo Done, or Hose Off moved. */
export function partnerScheduleTimesChanged(before, after) {
  if (!before || !after) return false;
  return (
    instantMs(before.startAt) !== instantMs(after.startAt) ||
    instantMs(before.cargoStartAt) !== instantMs(after.cargoStartAt) ||
    instantMs(before.endAt) !== instantMs(after.endAt) ||
    instantMs(before.doneAt) !== instantMs(after.doneAt)
  );
}

/**
 * Push schedule.updated when Opening, Closing, or Cargo Done changed.
 * @param {number} operationId
 * @param {{ startAt?: Date | string | null, endAt?: Date | string | null, doneAt?: Date | string | null } | null} before
 */
export async function triggerPartnerScheduleIfPartnerTimesChanged(operationId, before) {
  const after = await resolvePartnerCargoOpsWindow(pool, operationId);
  if (!partnerScheduleTimesChanged(before, after)) return;
  await triggerPartnerScheduleWebhookForOperation(operationId);
}

/** A claimed delivery that is still pending after this long (node crashed mid-send) is picked up again. */
export function webhookClaimLeaseMs() {
  const n = parseInt(process.env.INTEGRATION_WEBHOOK_CLAIM_LEASE_MS || '', 10);
  return Number.isFinite(n) && n >= 60_000 ? n : 600_000;
}

/**
 * Claim due deliveries for this node by pushing next_attempt_at forward (a lease), so another
 * node skips them. A successful send or a scheduled retry overwrites the lease.
 * @param {import('pg').Pool} db
 */
export async function claimDueWebhookDeliveries(db, limit = 20, leaseMs = webhookClaimLeaseMs()) {
  const { rows } = await db.query(
    `WITH picked AS (
       SELECT d.id
       FROM integration_webhook_deliveries d
       JOIN integration_webhook_endpoints e ON e.id = d.endpoint_id AND e.active
       WHERE d.status = 'pending' AND d.next_attempt_at <= NOW()
       ORDER BY d.id ASC
       LIMIT $1
       FOR UPDATE OF d SKIP LOCKED
     ), claimed AS (
       UPDATE integration_webhook_deliveries d
       SET next_attempt_at = NOW() + ($2::int * interval '1 millisecond')
       FROM picked
       WHERE d.id = picked.id
       RETURNING d.id, d.endpoint_id, d.delivery_id, d.event_type, d.payload, d.attempt_count
     )
     SELECT c.id, c.delivery_id, c.event_type, c.payload, c.attempt_count, e.url, e.secret_encrypted
     FROM claimed c
     JOIN integration_webhook_endpoints e ON e.id = c.endpoint_id
     ORDER BY c.id ASC`,
    [limit, leaseMs]
  );
  return rows;
}

/** @param {import('pg').Pool} db @param {number} limit */
export async function processWebhookDeliveryQueueOnce(db, limit = 20) {
  const batchRows = await claimDueWebhookDeliveries(db, limit);

  let processed = 0;
  for (const row of batchRows) {
    processed += 1;
    let secret;
    try {
      secret = decryptSecret(row.secret_encrypted);
    } catch (e) {
      await db.query(
        `UPDATE integration_webhook_deliveries
         SET status = 'failed', last_error = $2, attempt_count = attempt_count + 1, last_attempt_at = NOW()
         WHERE id = $1`,
        [row.id, `secret decrypt failed: ${e?.message || e}`.slice(0, 500)]
      );
      continue;
    }

    const body = JSON.stringify(row.payload);
    const timestampMs = Date.now();
    const signature = signWebhookPayload(secret, timestampMs, body);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), WEBHOOK_DELIVERY_TIMEOUT_MS);
    const startedAt = Date.now();

    try {
      const res = await fetch(row.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-JPS-Event': row.event_type,
          'X-JPS-Delivery-Id': row.delivery_id,
          'X-JPS-Timestamp': String(timestampMs),
          'X-JPS-Signature': `sha256=${signature}`,
          'User-Agent': 'JPS-Integration-Webhook/5.0',
        },
        body,
        signal: ctrl.signal,
      });
      clearTimeout(timer);

      const durationMs = Date.now() - startedAt;

      if (res.ok) {
        await db.query(
          `UPDATE integration_webhook_deliveries
           SET status = 'sent', sent_at = NOW(), attempt_count = attempt_count + 1, last_error = NULL,
               last_http_status = $2, last_duration_ms = $3, last_attempt_at = NOW()
           WHERE id = $1`,
          [row.id, res.status, durationMs]
        );
        continue;
      }

      const errText = `HTTP ${res.status} ${(await res.text()).slice(0, 300)}`;
      await scheduleRetryOrFail(db, row, errText, { httpStatus: res.status, durationMs });
    } catch (e) {
      clearTimeout(timer);
      const msg = e?.name === 'AbortError' ? 'delivery timed out' : e?.message || String(e);
      await scheduleRetryOrFail(db, row, msg.slice(0, 500), {
        httpStatus: null,
        durationMs: Date.now() - startedAt,
      });
    }
  }
  return processed;
}

/**
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {number} apiKeyId
 * @param {number} endpointId
 * @param {{ limit?: number, offset?: number, status?: string }} opts
 */
export async function listWebhookDeliveriesForEndpoint(db, apiKeyId, endpointId, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const statusFilter =
    opts.status && ['pending', 'sent', 'failed'].includes(String(opts.status))
      ? String(opts.status)
      : null;

  const ep = await db.query(
    `SELECT id FROM integration_webhook_endpoints WHERE id = $1 AND api_key_id = $2`,
    [endpointId, apiKeyId]
  );
  if (ep.rows.length === 0) return { error: 'not_found', deliveries: [], total: 0 };

  const countParams = statusFilter ? [endpointId, statusFilter] : [endpointId];
  const statusSql = statusFilter ? ' AND d.status = $2' : '';

  const countR = await db.query(
    `SELECT COUNT(*)::int AS c FROM integration_webhook_deliveries d WHERE d.endpoint_id = $1${statusSql}`,
    countParams
  );
  const total = countR.rows[0]?.c ?? 0;

  const listParams = [...countParams, limit, offset];
  const limitIdx = listParams.length - 1;
  const offsetIdx = listParams.length;

  const r = await db.query(
    `SELECT d.delivery_id, d.event_type, d.external_reference, d.status, d.attempt_count,
            d.last_error, d.created_at, d.sent_at, d.payload
     FROM integration_webhook_deliveries d
     WHERE d.endpoint_id = $1${statusSql}
     ORDER BY d.id DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    listParams
  );

  const deliveries = r.rows.map((row) => ({
    delivery_id: row.delivery_id,
    event_type: row.event_type,
    external_reference: row.external_reference,
    status: row.status,
    attempt_count: Number(row.attempt_count),
    last_error: row.last_error ?? null,
    created_at: row.created_at,
    sent_at: row.sent_at ?? null,
    payload: row.payload,
  }));

  return { deliveries, total };
}

/**
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {number} apiKeyId
 * @param {number} endpointId
 * @param {string} deliveryId
 */
export async function retryFailedWebhookDelivery(db, apiKeyId, endpointId, deliveryId) {
  const ep = await db.query(
    `SELECT id FROM integration_webhook_endpoints WHERE id = $1 AND api_key_id = $2`,
    [endpointId, apiKeyId]
  );
  if (ep.rows.length === 0) return { error: 'not_found' };

  const r = await db.query(
    `UPDATE integration_webhook_deliveries d
     SET status = 'pending', next_attempt_at = NOW(), last_error = NULL
     FROM integration_webhook_endpoints e
     WHERE d.endpoint_id = e.id AND e.id = $1 AND e.api_key_id = $2
       AND d.delivery_id = $3 AND d.status = 'failed'
     RETURNING d.delivery_id`,
    [endpointId, apiKeyId, deliveryId]
  );
  if (r.rows.length === 0) return { error: 'not_found_or_not_failed' };
  return { ok: true, delivery_id: r.rows[0].delivery_id };
}

/** @param {{ httpStatus: number | null, durationMs: number }} attemptInfo */
export async function scheduleRetryOrFail(db, row, errText, attemptInfo) {
  const attempt = Number(row.attempt_count ?? 0) + 1;
  const { httpStatus, durationMs } = attemptInfo;
  if (attempt >= WEBHOOK_RETRY_DELAYS_MS.length) {
    await db.query(
      `UPDATE integration_webhook_deliveries
       SET status = 'failed', attempt_count = $2, last_error = $3,
           last_http_status = $4, last_duration_ms = $5, last_attempt_at = NOW()
       WHERE id = $1`,
      [row.id, attempt, errText, httpStatus, durationMs]
    );
    return;
  }
  const delay = WEBHOOK_RETRY_DELAYS_MS[attempt - 1] ?? WEBHOOK_RETRY_DELAYS_MS.at(-1);
  await db.query(
    `UPDATE integration_webhook_deliveries
     SET attempt_count = $2, last_error = $3,
         last_http_status = $5, last_duration_ms = $6, last_attempt_at = NOW(),
         next_attempt_at = NOW() + ($4::int * interval '1 millisecond')
     WHERE id = $1`,
    [row.id, attempt, errText, delay, httpStatus, durationMs]
  );
}
