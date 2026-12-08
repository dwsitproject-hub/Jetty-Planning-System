-- Stop reasons added for the December 2026 backfill of Bontang's loading / discharge rate reports.
-- Blow & pigging and re-blow (loading), blow line (unloading, kept apart for finer reporting)
-- and minor leakage. Codes that already exist are left as they are, so this is safe to run
-- after the same reasons were added by hand in Master → No-flow reasons.
-- Rollback: Backend/rollback/161_rollback_no_flow_reasons_backfill_ops.sql

BEGIN;

-- Re-apply after the rollback script: turn the deactivated rows back on.
UPDATE public.master_no_flow_reasons
SET is_active = TRUE, updated_at = NOW()
WHERE deleted_at IS NULL AND NOT is_active AND UPPER(code) IN ('BPG', 'RBL', 'BLL', 'LEK');

INSERT INTO public.master_no_flow_reasons (code, name_en, name_id, category, requires_note, sort_order)
SELECT v.code, v.name_en, v.name_id, v.category, FALSE, v.sort_order
FROM (VALUES
  ('BPG', 'Blow & pigging', 'Blow & pigging', 'terminal', 290),
  ('RBL', 'Re-blow',        'Blow ulang',     'terminal', 291),
  ('BLL', 'Blow line',      'Blow line',      'terminal', 292),
  ('LEK', 'Minor leakage',  'Kebocoran kecil', 'terminal', 293)
) AS v(code, name_en, name_id, category, sort_order)
WHERE NOT EXISTS (
  SELECT 1 FROM public.master_no_flow_reasons r WHERE UPPER(r.code) = v.code AND r.deleted_at IS NULL
);

COMMIT;
