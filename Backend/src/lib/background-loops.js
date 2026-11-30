/**
 * Queue loops that run beside the API on a normal node (JPS_ROLE=all) or alone on a worker node.
 * Each claims its rows in the database, so several nodes can run them at once.
 */
import { startNotificationEmailWorker } from './notification-email-worker.js';
import { startIntegrationWebhookWorker } from './integration-webhook-worker.js';
import { startIntegrationLogRetention } from './integration-log-retention.js';

export function startBackgroundLoops() {
  startNotificationEmailWorker();
  startIntegrationWebhookWorker();
  startIntegrationLogRetention();
}
