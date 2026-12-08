-- Rollback migration 161. Nothing is deleted: stops already recorded keep their reason.
-- The four reasons are deactivated (hidden from the stop form) and the migration can run again.

BEGIN;

UPDATE public.master_no_flow_reasons
SET is_active = FALSE, updated_at = NOW()
WHERE deleted_at IS NULL
  AND UPPER(code) IN ('BPG', 'RBL', 'BLL', 'LEK');

DELETE FROM public.schema_migrations WHERE name = '161_no_flow_reasons_backfill_ops.sql';

COMMIT;
