/**
 * Polls notification_deliveries (email, queued), sends via SMTP when configured.
 */
import { pool } from '../db.js';
import { getFromAddress, getEffectiveSmtpConfig, isSmtpSendingConfigured } from './smtp-config.js';
import { sendSmtpMail } from './smtp-send.js';
import { onShutdown, trackTask } from './lifecycle.js';
import {
  isNotificationEmailEnabled,
  loadNotificationTemplate,
  renderTemplate,
  insertInAppNotificationForUser,
} from './notifications.js';

/** Reject malformed or injection-prone recipient addresses before SMTP send. */
export function isValidRecipientEmail(address) {
  const a = String(address || '').trim();
  if (!a || a.length > 254) return false;
  if (/[\r\n]/.test(a) || /[<>]/.test(a)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a);
}

/** A claim older than this is treated as abandoned (node crashed mid-send) and can be claimed again. */
export function emailClaimLeaseMs() {
  const n = parseInt(process.env.NOTIFICATION_EMAIL_CLAIM_LEASE_MS || '', 10);
  return Number.isFinite(n) && n >= 60_000 ? n : 600_000;
}

/**
 * Claim a batch of queued emails for this node. Rows another node is claiming are skipped,
 * so each email is sent by one node only.
 * @param {import('pg').Pool} db
 */
export async function claimQueuedEmails(db, limit = 15, leaseMs = emailClaimLeaseMs()) {
  const { rows } = await db.query(
    `WITH picked AS (
       SELECT nd.id
       FROM notification_deliveries nd
       JOIN notifications n ON n.id = nd.notification_id
       JOIN users u ON u.id = n.user_id AND u.deleted_at IS NULL
       WHERE nd.channel = 'email' AND nd.status = 'queued'
         AND (nd.claimed_at IS NULL OR nd.claimed_at < NOW() - ($2::int * interval '1 millisecond'))
       ORDER BY nd.id ASC
       LIMIT $1
       FOR UPDATE OF nd SKIP LOCKED
     ), claimed AS (
       UPDATE notification_deliveries nd
       SET claimed_at = NOW()
       FROM picked
       WHERE nd.id = picked.id
       RETURNING nd.id, nd.notification_id
     )
     SELECT c.id AS delivery_id, c.notification_id, n.user_id, n.port_id, n.event_key, n.payload,
            u.email AS user_email, u.username
     FROM claimed c
     JOIN notifications n ON n.id = c.notification_id
     JOIN users u ON u.id = n.user_id
     ORDER BY c.id ASC`,
    [limit, leaseMs]
  );
  return rows;
}

/**
 * @returns {Promise<number>} processed count
 */
export async function processNotificationEmailQueueOnce(limit = 15) {
  const rows = await claimQueuedEmails(pool, limit);

  let processed = 0;
  const from = await getFromAddress(pool);

  for (const row of rows) {
    const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
    const strVars = Object.fromEntries(
      Object.entries(payload).map(([k, v]) => [k, v == null ? '' : String(v)])
    );
    const emailTpl = await loadNotificationTemplate(pool, row.event_key, 'email');
    if (!emailTpl) {
      await pool.query(
        `UPDATE notification_deliveries SET status = 'failed', error_text = $2, updated_at = NOW() WHERE id = $1`,
        [row.delivery_id, 'No email template']
      );
      processed += 1;
      continue;
    }
    const subject = renderTemplate(emailTpl.title_template, strVars);
    const text = renderTemplate(emailTpl.body_template, strVars);
    const to = row.user_email;

    const smtpCfg = await getEffectiveSmtpConfig(pool);
    if (!isSmtpSendingConfigured(smtpCfg)) {
      await pool.query(
        `UPDATE notification_deliveries
         SET status = 'skipped', error_text = $2, updated_at = NOW()
         WHERE id = $1`,
        [row.delivery_id, 'SMTP not configured — set SMTP_* in Backend/.env on the API host']
      );
      processed += 1;
      continue;
    }

    try {
      if (!to || !String(to).trim()) {
        await pool.query(
          `UPDATE notification_deliveries SET status = 'skipped', error_text = $2, updated_at = NOW() WHERE id = $1`,
          [row.delivery_id, 'User has no email address']
        );
        processed += 1;
        continue;
      }

      const toAddress = String(to).trim();
      if (!isValidRecipientEmail(toAddress)) {
        await pool.query(
          `UPDATE notification_deliveries SET status = 'failed', error_text = $2, updated_at = NOW() WHERE id = $1`,
          [row.delivery_id, 'Invalid recipient email address']
        );
        processed += 1;
        continue;
      }

      const info = await sendSmtpMail(pool, {
        from,
        to: toAddress,
        subject,
        text,
      });
      await pool.query(
        `UPDATE notification_deliveries
         SET status = 'sent', provider_message_id = $2, updated_at = NOW()
         WHERE id = $1`,
        [row.delivery_id, info?.messageId ?? null]
      );
      processed += 1;

      const echoTpl = await loadNotificationTemplate(pool, 'notification.email_echo', 'in_app');
      if (echoTpl) {
        const detail =
          row.event_key === 'shipment_plan.submitted'
            ? `We emailed you about shipment plan ${strVars.planReference || ''}. Check your inbox.`.trim()
            : row.event_key === 'shipment_plan.partner_submitted'
              ? `We emailed you about partner submission ${strVars.planReference || ''} (${strVars.partnerName || 'partner'}). Check your inbox.`.trim()
              : row.event_key === 'operation.signoff_requested'
              ? `We emailed you about clearance / sign-off for ${strVars.vesselName || 'a vessel'}. Check your inbox.`.trim()
              : row.event_key === 'operation.sla_etc_d1'
                ? `We emailed you an SLA D-1 reminder for ${strVars.vesselName || 'a vessel'}. Check your inbox.`.trim()
                : row.event_key === 'operation.sla_etc_breach'
                  ? `We emailed you an SLA breach alert for ${strVars.vesselName || 'a vessel'}. Check your inbox.`.trim()
                  : 'A notification email was sent. Check your inbox.';
        const echoTitle = renderTemplate(echoTpl.title_template, { detail });
        const echoBody = renderTemplate(echoTpl.body_template, { detail });
        const echoCorrelation = `email_echo:${row.delivery_id}`;
        await insertInAppNotificationForUser(pool, {
          userId: row.user_id,
          portId: row.port_id,
          eventKey: 'notification.email_echo',
          correlationId: echoCorrelation,
          title: echoTitle,
          body: echoBody,
          kind: 'email_sent',
          payload: { detail, parentEventKey: row.event_key },
        });
      }
    } catch (err) {
      const msg = err?.message || String(err);
      await pool.query(
        `UPDATE notification_deliveries SET status = 'failed', error_text = $2, updated_at = NOW() WHERE id = $1`,
        [row.delivery_id, msg.slice(0, 2000)]
      );
      processed += 1;
    }
  }

  return processed;
}

let intervalId = null;

export function startNotificationEmailWorker() {
  if (!isNotificationEmailEnabled()) {
    console.log('[notifications] email worker disabled (NOTIFICATION_EMAIL_ENABLED=false)');
    return;
  }
  const intervalMs = Math.max(5000, parseInt(process.env.NOTIFICATION_EMAIL_POLL_MS || '20000', 10) || 20000);
  if (intervalId) return;
  intervalId = setInterval(() => {
    trackTask(
      processNotificationEmailQueueOnce(20).catch((err) => {
        console.error('[notifications] email worker', err?.message || err);
      })
    );
  }, intervalMs);
  intervalId.unref?.();
  onShutdown(() => clearInterval(intervalId));
}
